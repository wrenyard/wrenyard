// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import React, { act } from 'react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ActivityItem, ActivityReadState } from '@wrenyard/protocol/daemon';
import { ActivityMenu } from '../src/renderer/app/IconRail';
import { useActivityOverlay } from '../src/renderer/app/useActivityOverlay';
import { ActivityFeedView } from '../src/renderer/app/side-panel/ActivityFeedView';
import { useActivityReadState, useTicketActivity } from '../src/renderer/app/useTicketActivity';
import { mergeReadState, READ_STATE_EVENT, saveReadState } from '../src/renderer/lib/activity-read-state';
import { executeCommand } from '../src/renderer/lib/commands';
import { closeSidePanel, getSidePanelState, openSidePanel } from '../src/renderer/lib/side-panel';

// The nodes take every read mark through the shell; they are replaced by a recorder here.
const nodes = vi.hoisted(() => ({ markRead: vi.fn((state: ActivityReadState) => Promise.resolve(state)) }));
vi.mock('../src/renderer/lib/desktop', async importOriginal => ({
  ...await importOriginal<typeof import('../src/renderer/lib/desktop')>(),
  shell: { platform: 'darwin', ticket: { activity: Object.assign(vi.fn(), { markRead: nodes.markRead }) } },
  useShellPage: () => 'work',
  onCommandAction: vi.fn(), onNotificationShow: vi.fn(), onViewChanged: vi.fn(),
  onWindowStateChanged: vi.fn(), onAppearanceChanged: vi.fn(),
}));

let host: HTMLDivElement;
let root: Root;
let items: ActivityItem[];
let queryClient: QueryClient;
const visit = vi.fn();
const queryKey = ['ticket-activity', 0];

function Shell() {
  const activity = useTicketActivity(0, false, false);
  const visibleItems = activity.data?.items ?? [];
  const read = useActivityReadState(visibleItems);
  const overlay = useActivityOverlay(false);
  return <ActivityMenu open={overlay.open} setOpen={overlay.setOpen} unread={read.unreadIds.size}>
    <ActivityFeedView items={visibleItems} {...read} onOpen={item => overlay.close(() => visit(item))}
      pending={activity.isPending} failed={activity.isError} retry={() => { void activity.refetch(); }} />
  </ActivityMenu>;
}

function renderShell() {
  return act(() => root.render(<QueryClientProvider client={queryClient}><Shell /></QueryClientProvider>));
}

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  closeSidePanel();
  localStorage.clear();
  visit.mockClear();
  nodes.markRead.mockClear();
  const now = Date.now();
  items = [
    { id: 'TKT-1:h2', kind: 'done', title: '导出报表', ticketKey: 'TKT-1', ticketType: 'task', at: new Date(now - 1000).toISOString() },
    { id: 'TKT-2:h4', kind: 'done', title: '修复格式', ticketKey: 'TKT-2', ticketType: 'bug', at: new Date(now - 2000).toISOString() },
    { id: 'TKT-3:review:h2', kind: 'review', title: '验收新版报表', ticketKey: 'TKT-3', ticketType: 'story', at: new Date(now - 2 * 86_400_000).toISOString() },
  ];
  queryClient = new QueryClient();
  queryClient.setQueryData(queryKey, { items });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
});
afterEach(async () => {
  await act(() => root.unmount());
  queryClient.clear();
  closeSidePanel();
  host.remove();
  vi.unstubAllGlobals();
});

const bell = () => host.querySelector<HTMLButtonElement>('button[aria-label="动态"]')!;
const badge = () => bell().querySelector('[data-activity-badge]') ? bell().getAttribute('aria-description')?.split(' ')[0] : undefined;
const panel = () => document.querySelector('[role="dialog"][aria-label="动态"]');
const unread = () => panel()?.querySelectorAll('[data-unread-dot]').length ?? 0;
const show = () => act(() => bell().click());
const click = (label: string) => act(() => [...panel()!.querySelectorAll('button')]
  .find(button => button.getAttribute('aria-label') === label || button.textContent?.includes(label))!.click());
const markAllButton = () => panel()?.querySelector<HTMLButtonElement>('button[aria-label="全部已读"]');
/** The page reloads with the same browser storage. */
async function reloadShell() {
  await act(() => root.unmount());
  host.remove();
  closeSidePanel();
  queryClient = new QueryClient();
  queryClient.setQueryData(queryKey, { items });
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await renderShell();
}
/** One completion from three days ago and one from just now: a new browser counts only the recent one as unread. */
function recentAndOldItems() {
  const now = Date.now();
  items = [
    { id: 'TKT-8:h1', kind: 'done', title: '三天前的报表', ticketKey: 'TKT-8', ticketType: 'task', at: new Date(now - 3 * 86_400_000).toISOString() },
    { id: 'TKT-9:h1', kind: 'done', title: '刚才的报表', ticketKey: 'TKT-9', ticketType: 'task', at: new Date(now - 1000).toISOString() },
  ];
  queryClient.setQueryData(queryKey, { items });
}

// December 4 notification decision: older daemons can still return historical start entries.
it('shows no unread activity for a start and shows the ticket once it is complete', async () => {
  const completed = items[0]!;
  const started = { ...completed, id: 'TKT-1:h2', kind: 'started', detail: '开始执行' };
  queryClient.setQueryData(queryKey, { items: [started] });
  await renderShell();
  await act(() => bell().click());
  expect(panel()?.textContent).toContain('最近 7 天没有动态');
  expect(panel()?.textContent).not.toContain(completed.title);
  expect(badge()).toBeUndefined();
  expect(unread()).toBe(0);

  await act(async () => {
    vi.useFakeTimers();
    try {
      queryClient.setQueryData(queryKey, { items: [completed, started] });
      await vi.advanceTimersByTimeAsync(0);
    } finally { vi.useRealTimers(); }
  });
  expect(badge()).toBe('1');
  expect(panel()?.textContent).toContain('已完成');
  expect(panel()?.textContent).not.toContain('开始执行');
  expect(unread()).toBe(1);
  await click(completed.title);
  expect(visit).toHaveBeenCalledWith(completed);
  expect(panel()).toBeNull();
  expect(badge()).toBeUndefined();
});

// Source: 2026-12-12 notification hierarchy request: the event status is the headline, the ticket key and title the secondary line.
it('leads with the event status and shows the ticket key and title on the secondary line', async () => {
  const now = Date.now();
  items = [
    { id: 'TKT-1:h2', kind: 'done', title: '导出报表', ticketKey: 'TKT-1', ticketType: 'task', at: new Date(now - 1000).toISOString() },
    { id: 'TKT-2:h4', kind: 'done', title: '废弃重复单', ticketKey: 'TKT-2', ticketType: 'bug', at: new Date(now - 2000).toISOString(), detail: '已关闭' },
    { id: 'TKT-3:review:h2', kind: 'review', title: '验收新版报表', ticketKey: 'TKT-3', ticketType: 'story', at: new Date(now - 2 * 86_400_000).toISOString() },
    { id: 'TKT-4:review:h3', kind: 'review', title: '修复构建', ticketKey: 'TKT-4', ticketType: 'task', at: new Date(now - 1000).toISOString(), detail: '门禁未通过' },
  ];
  queryClient.setQueryData(queryKey, { items });
  await renderShell();
  await act(() => bell().click());
  const rows = [...panel()!.querySelectorAll('li > button')];
  // Reviews pin first, then completions newest first; within each row the headline (child 2) precedes the time and the secondary line (child 4).
  const shown = [items[2]!, items[3]!, items[0]!, items[1]!];
  expect(rows.map(row => row.children[2]!.textContent)).toEqual(['需要关注', '门禁未通过', '任务已完成', '缺陷已关闭']);
  expect(rows.map(row => row.children[4]!.textContent)).toEqual(shown.map((item, i) => `${['', '', '任务单', '缺陷单'][i]}${item.ticketKey}${item.title}`));
  expect(rows[3]!.children[1]!.className).toContain('text-muted-foreground');
  for (const [index, row] of rows.entries()) {
    expect(row.children[2]!.className).toContain('font-medium');
    expect(row.children[2]!.className).toContain('truncate');
    expect(row.children[4]!.className).toContain('text-muted-foreground');
    expect(row.children[3]!.tagName).toBe('TIME');
    expect(row.querySelector('span.font-mono')!.textContent).toBe(shown[index]!.ticketKey);
    expect(row.querySelector('span.truncate')!.textContent).toBe(row.children[2]!.textContent);
  }
});

it('shows the completion, type label and distinct icon for each ticket type', async () => {
  const cases = [
    ['story', '用户故事已完成', '用户故事', 'bookmark'],
    ['bug', '缺陷已修复', '缺陷单', 'bug'],
    ['task', '任务已完成', '任务单', 'square-check'],
    ['subtask', '任务已完成', '任务单', 'list-tree'],
    ['epic', '史诗已完成', '史诗', 'zap'],
  ] as const;
  const at = new Date().toISOString();
  items = cases.map(([ticketType], i) => ({ ticketType, kind: 'done', id: ticketType, ticketKey: `TKT-${i + 1}`, title: '报表', at }));
  queryClient.setQueryData(queryKey, { items });
  await renderShell();
  await show();
  const rows = panel()!.querySelectorAll('li > button');
  for (const [index, [, title, label, icon]] of cases.entries()) {
    const row = rows[index]!;
    expect(row.querySelector('span.truncate')?.textContent).toBe(title);
    expect(row.textContent).toContain(`${label}TKT-${index + 1}报表`);
    expect(row.querySelector(`svg.lucide-${icon}`)).not.toBeNull();
  }
});

// Activity feed specification ACT_1c.
it('pins reviews, counts the dots and preserves pending decisions when marking all read', async () => {
  await renderShell();
  expect(badge()).toBe('3');
  await act(() => bell().click());
  expect(panel()?.querySelector('h2')?.textContent).toBe('需要你处理 (1)');
  expect(panel()?.textContent).toContain('已完成');
  expect(unread()).toBe(3);
  await click('修复格式');
  expect(visit).toHaveBeenCalledWith(items[1]);
  await show();
  expect(unread()).toBe(2);
  expect(badge()).toBe('2');
  await click('全部已读');
  expect(unread()).toBe(1);
  expect(badge()).toBe('1');
  await click('验收新版报表');
  expect(visit).toHaveBeenCalledWith(items[2]);
  expect(unread()).toBe(0);
  expect(badge()).toBeUndefined();
  // Marked ids stay in the cursor, as they do on the nodes; the advanced cutoff covers the rest.
  expect(JSON.parse(localStorage.getItem('wrenyard.feed.readState')!)).toEqual({ lastReadAt: items[0]!.at, readIds: [items[1]!.id, items[2]!.id] });
});

// Source: 2026-12-09 unified peer view and layered transport spec, section 4.6.
it('sends each read mark to the nodes and follows a merged cursor that comes back', async () => {
  await renderShell();
  await act(() => bell().click());
  await click('修复格式');
  expect(nodes.markRead).toHaveBeenCalledTimes(1);
  const sent = nodes.markRead.mock.calls[0]![0];
  // Only the marked id is shared; the starting cursor of a browser that saved none stays local.
  expect(sent).toEqual({ lastReadAt: new Date(0).toISOString(), readIds: [items[1]!.id] });
  // Another device marked the first item read: the merged cursor clears its dot here as well.
  const merged = mergeReadState(sent, { lastReadAt: items[0]!.at, readIds: [items[0]!.id] });
  await act(() => { window.dispatchEvent(new CustomEvent(READ_STATE_EVENT, { detail: merged })); });
  await show();
  expect(unread()).toBe(1);
  expect(badge()).toBe('1');
});

// Source: 2026-12-09 unified peer view and layered transport spec, section 4.6.
it('writes "全部已读" to the nodes and clears the red dot when only completions are unread', async () => {
  queryClient.setQueryData(queryKey, { items: items.filter(item => item.kind === 'done') });
  await renderShell();
  await act(() => bell().click());
  await click('全部已读');
  expect(nodes.markRead).toHaveBeenCalledTimes(1);
  expect(nodes.markRead).toHaveBeenCalledWith({ lastReadAt: items[0]!.at, readIds: [] });
  expect(unread()).toBe(0);
  expect(badge()).toBeUndefined();
});

// Source: 2026-12-09 unified peer view and layered transport spec, section 4.6. Only what the person marked is shared, so a browser that never
// pressed "全部已读" keeps its own last-day starting baseline, also after the first mark was saved.
it('keeps the last-day starting baseline across a reload after the first read mark', async () => {
  recentAndOldItems();
  await renderShell();
  expect(badge()).toBe('1');
  await act(() => bell().click());
  await click('刚才的报表');
  expect(badge()).toBeUndefined();
  await reloadShell();
  expect(badge()).toBeUndefined();
  await act(() => bell().click());
  expect(unread()).toBe(0);
});

// Source: section 4.6. The nodes may hold read ids without any cutoff; that cursor is cached and announced here, and the baseline stays.
it('keeps the last-day starting baseline across a reload after the nodes returned a cursor without a cutoff', async () => {
  recentAndOldItems();
  await renderShell();
  expect(badge()).toBe('1');
  const cursor = { lastReadAt: new Date(0).toISOString(), readIds: ['TKT-9:h1'] };
  await act(() => { saveReadState(cursor); window.dispatchEvent(new CustomEvent(READ_STATE_EVENT, { detail: cursor })); });
  expect(badge()).toBeUndefined();
  await reloadShell();
  expect(badge()).toBeUndefined();
  await act(() => bell().click());
  expect(unread()).toBe(0);
});

// Activity feed specification ACT_1c.
it('renders the feed when local storage operations fail', async () => {
  const fail = () => { throw new Error('Storage disabled'); };
  vi.stubGlobal('localStorage', { getItem: fail, setItem: fail });
  await renderShell();
  await act(() => bell().click());
  await click('验收新版报表');
  expect(visit).toHaveBeenCalledWith(items[2]);
  await show();
  expect(unread()).toBe(3);
  expect(badge()).toBe('3');
});

// Activity feed specification ACT_1d.
it('toggles the notification popover from the bell and the command without closing ticket detail', async () => {
  openSidePanel({ view: 'ticket', generation: 1, ticketKey: 'TKT-1' });
  await renderShell();
  expect(bell().getAttribute('aria-expanded')).toBe('false');
  await show();
  expect(panel()).not.toBeNull();
  expect(bell().getAttribute('aria-expanded')).toBe('true');
  await show();
  expect(panel()).toBeNull();
  await act(() => expect(executeCommand('feed.toggle')).toBe(true));
  expect(panel()).not.toBeNull();
  await act(() => expect(executeCommand('feed.toggle')).toBe(true));
  expect(panel()).toBeNull();
  expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: 'TKT-1' });
});

it('merges bot alerts into chronological date groups in reverse time order without a separate bot alert group', async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    const base = new Date(2026, 11, 25, 18, 0, 0);
    vi.setSystemTime(base);
    const iso = (daysAgo: number, hoursAgo: number, minsAgo = 0) =>
      new Date(base.getTime() - daysAgo * 86_400_000 - hoursAgo * 3_600_000 - minsAgo * 60_000).toISOString();

    items = [
      { id: 'alert:today-older', kind: 'bot.alert', botId: 'chief', title: 'PC3 巡检异常', detail: '工作区同步异常', severity: 'warning', at: iso(0, 4) },
      { id: 'TKT-10:h1', kind: 'done', title: '重构项目页进度圆环布局', ticketKey: 'TKT-10', ticketType: 'task', at: iso(0, 0, 2) },
      { id: 'alert:yesterday', kind: 'bot.alert', botId: 'proj-bot', title: '昨日构建告警', detail: '构建耗时偏高', severity: 'warning', at: iso(1, 2) },
      { id: 'TKT-11:h1', kind: 'done', title: '更早完成的单据', ticketKey: 'TKT-11', ticketType: 'bug', at: iso(3, 1) },
      { id: 'alert:today-newer', kind: 'bot.alert', botId: 'chief', title: '刚收到的巡检提醒', detail: '磁盘占用偏高', severity: 'info', at: iso(0, 0, 1) },
      { id: 'TKT-12:review:h1', kind: 'review', title: '待验收单据', ticketKey: 'TKT-12', ticketType: 'story', at: iso(2, 0) },
    ];
    queryClient.setQueryData(queryKey, { items });
    await renderShell();
    await show();

    const sections = [...panel()!.querySelectorAll('section')];
    expect(sections.map(section => section.querySelector('h2')?.textContent)).toEqual([
      '需要你处理 (1)',
      '今天',
      '昨天',
      '12月22日',
    ]);
    expect(panel()?.textContent).not.toContain('Bot 主动提醒');

    const todayHeadlines = [...sections[1]!.querySelectorAll('li > button')].map(row => row.children[2]!.textContent);
    expect(todayHeadlines).toEqual(['刚收到的巡检提醒', '任务已完成', 'PC3 巡检异常']);

    const yesterdayHeadlines = [...sections[2]!.querySelectorAll('li > button')].map(row => row.children[2]!.textContent);
    expect(yesterdayHeadlines).toEqual(['昨日构建告警']);

    const earlierHeadlines = [...sections[3]!.querySelectorAll('li > button')].map(row => row.children[2]!.textContent);
    expect(earlierHeadlines).toEqual(['缺陷已修复']);
  } finally {
    vi.useRealTimers();
  }
});

it('places the mark-all-read CheckCheck icon button in the first group header and hides it in empty state', async () => {
  await renderShell();
  await show();

  const sections = [...panel()!.querySelectorAll('section')];
  expect(sections).toHaveLength(2);
  // No standalone sticky top bar above the sections.
  expect(panel()!.querySelector('.sticky')).toBeNull();

  const firstHeader = sections[0]!.querySelector('h2')!.parentElement!;
  const button = markAllButton()!;
  expect(button).toBeTruthy();
  expect(firstHeader.contains(button)).toBe(true);
  expect(firstHeader.className).toContain('justify-between');
  expect(sections[1]!.querySelector('button[aria-label="全部已读"]')).toBeNull();
  expect(button.getAttribute('title')).toBe('全部已读');
  expect(button.querySelector('svg.lucide-check-check')).not.toBeNull();
  expect(button.className).toContain('pointer-coarse:min-h-11');
  expect(button.className).toContain('pointer-coarse:min-w-11');
  expect(button.disabled).toBe(false);

  vi.useFakeTimers();
  try {
    await act(async () => {
      for (const type of ['pointerover', 'mouseenter', 'mousemove']) {
        button.dispatchEvent(new PointerEvent(type, { bubbles: true, pointerType: 'mouse' }));
      }
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(document.querySelector('[data-slot="tooltip-content"]')?.textContent).toBe('全部已读');
  } finally {
    vi.useRealTimers();
  }

  // Marking all read disables the button even though the review item remains unread.
  await click('全部已读');
  expect(markAllButton()!.disabled).toBe(true);
  expect(unread()).toBe(1);

  // Empty state renders no mark-all-read bar or icon button.
  await act(async () => {
    vi.useFakeTimers();
    try {
      queryClient.setQueryData(queryKey, { items: [] });
      await vi.advanceTimersByTimeAsync(0);
    } finally { vi.useRealTimers(); }
  });
  expect(panel()!.textContent).toContain('最近 7 天没有动态');
  expect(markAllButton()).toBeNull();
});

it('batch-marks unread non-review items for a single ticket without affecting reviews or story items', async () => {
  const now = Date.now();
  const ticketItems: ActivityItem[] = [
    { id: 'TKT-1:done:1', kind: 'done', title: '导出报表', ticketKey: 'TKT-1', ticketType: 'task', at: new Date(now - 2000).toISOString() },
    { id: 'TKT-1:done:2', kind: 'done', title: '导出报表（重跑）', ticketKey: 'TKT-1', ticketType: 'task', at: new Date(now - 1000).toISOString() },
    { id: 'TKT-1:review:1', kind: 'review', title: '确认导出范围', ticketKey: 'TKT-1', ticketType: 'task', at: new Date(now - 3000).toISOString() },
    { id: 'TKT-2:done:1', kind: 'done', title: '用户故事完成', ticketKey: 'TKT-2', ticketType: 'story', at: new Date(now - 1500).toISOString() },
  ];
  let latest!: ReturnType<typeof useActivityReadState>;
  function Harness() {
    latest = useActivityReadState(ticketItems);
    return null;
  }
  await act(() => root.render(<Harness />));
  expect([...latest.unreadIds].sort()).toEqual(['TKT-1:done:1', 'TKT-1:done:2', 'TKT-1:review:1', 'TKT-2:done:1']);

  await act(() => { latest.markTicketRead('TKT-1'); });
  expect([...latest.unreadIds].sort()).toEqual(['TKT-1:review:1', 'TKT-2:done:1']);
  expect(nodes.markRead).toHaveBeenCalledTimes(1);
  expect(nodes.markRead).toHaveBeenCalledWith({
    lastReadAt: new Date(0).toISOString(),
    readIds: ['TKT-1:done:1', 'TKT-1:done:2'],
  });

  // Calling again for an already-read ticket does not emit redundant sync writes.
  nodes.markRead.mockClear();
  await act(() => { latest.markTicketRead('TKT-1'); });
  expect(nodes.markRead).not.toHaveBeenCalled();
});
