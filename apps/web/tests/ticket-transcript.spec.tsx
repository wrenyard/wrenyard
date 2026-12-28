// @vitest-environment happy-dom
// Source: the ticket Transcript redesign's window, scrolling and presentation acceptance cases.
import { appendFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  PiRuntimeService,
  RpcRouter,
  TicketBoard,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerTicketHandlers,
  workerEventsCopy,
  workerFiles,
} from '../../../tests/spec/_web-daemon';
import { lightboxState, setLightboxState } from '../src/renderer/components/lightbox-store';
import { transport } from '../src/renderer/lib/node-transport';
import { TicketSessionInspector } from '../src/renderer/pages/tickets/TicketSessionInspector';
import { transcriptBlocks } from '../src/renderer/pages/tickets/transcript-blocks';
import { normalizeTranscript } from '../src/renderer/pages/tickets/transcript-model';
import { anchorAfterPrepend, isNearBottom } from '../src/renderer/pages/tickets/transcript-scroll';
import { appendLive, fromTail, prependOlder } from '../src/renderer/pages/tickets/transcript-window';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

type Event = Record<string, unknown>;
const text = (content: string, role = 'assistant') => ({ type: 'message_end', message: { role, content } });
const call = (id: string) => ({ type: 'tool_execution_start', toolCallId: id, toolName: 'read', args: { path: 'guide.md' }, timestamp: 1000 });
const result = (id: string, isError = false) => ({ type: 'tool_execution_end', toolCallId: id, toolName: 'read', isError, timestamp: 1400, result: { content: 'result' } });
const thought = (thinking: string) => ({ type: 'thinking', thinking });
const assistant = (...content: Event[]) => ({ type: 'message_end', message: { role: 'assistant', content } });
const read = (id: string) => ({ type: 'toolCall', id, name: 'read', arguments: { path: `${id}.md` } });
const run = [assistant(thought('First check'), read('a')), result('a'), assistant(thought('Second check'), read('b')), result('b')];
const page = (events: Event[], offsets: number[], nextCursor: number, startCursor = offsets[0]) => ({
  events, offsets, nextCursor, startCursor, atStart: startCursor === 0,
});
const jsonl = (events: Event[]) => events.map(event => JSON.stringify(event) + '\n').join('');

describe('Transcript window', () => {
  it('prepends older rows in byte order and keeps each offset once', () => {
    const older = [text('one'), text('two'), text('duplicate')];
    const tail = [text('three'), text('four')];
    const merged = prependOlder(fromTail(page(tail, [20, 30], 40)), page(older, [0, 10, 20], 20));
    expect(merged).toEqual({ events: [...older.slice(0, 2), ...tail], offsets: [0, 10, 20, 30], startCursor: 0, liveCursor: 40, atStart: true });
  });

  it('replaces stale snapshots at and after the requested cursor, preserving the opening message key', () => {
    const start = { ...text('', 'assistant'), type: 'message_start' };
    const snapshot = { ...text('partial'), type: 'message_update', provisional: true };
    const tail = fromTail(page([start, snapshot, { ...snapshot, message: { role: 'assistant', content: 'latest' } }], [0, 10, 20], 40));
    expect(tail.liveCursor).toBe(10);
    const final = appendLive(tail, page([text('final')], [40], 50), 10);
    expect(final.offsets).toEqual([0, 40]);
    expect(normalizeTranscript(final.events, final.offsets)).toMatchObject([{ key: 0, text: 'final' }]);
  });

  // Source: pi native session transcript spec, section 10 case 4 (live tail).
  it('replaces a provisional tail that kept its offsets while its turn grew (live tail)', () => {
    const stored = [text('question', 'user'), text('earlier answer')];
    const thinking = (delta: string) => ({ type: 'message_update', provisional: true, message: { role: 'assistant', content: [{ type: 'thinking', thinking: delta }] } });
    const window = fromTail(page([...stored, thinking('a')], [0, 20, 40], 40));
    expect(window.liveCursor).toBe(40);
    // The next poll repeats the offset with the turn as it has grown since.
    const grown = appendLive(window, page([thinking('abc')], [40], 40), 40);
    expect(normalizeTranscript(grown.events, grown.offsets).at(-1)).toMatchObject({ key: 40, thoughts: [{ text: 'abc', thinking: true }] });
    // A page that repeats a settled tail still merges into the window it already is.
    const settled = fromTail(page(stored, [0, 20], 40));
    expect(appendLive(settled, page([], [], 40), 40)).toBe(settled);
  });

  // Regression: a stored line reuses the byte offset of the live snapshot it supersedes.
  it('replaces both snapshots and partial tool output at unchanged offsets across successive polls', () => {
    const snapshot = { ...assistant(thought('checking')), type: 'message_update', provisional: true };
    let window = fromTail(page([snapshot], [0], 0));
    const poll = (event: Event, next: number) => {
      window = appendLive(window, page([event], [window.liveCursor], next), window.liveCursor);
    };
    poll(assistant({ type: 'toolCall', id: 'a', name: 'bash', arguments: { command: 'ls' } }), 100);
    poll({ type: 'tool_execution_update', toolCallId: 'a', toolName: 'bash', partialResult: { content: 'partial' }, provisional: true }, 100);
    expect(normalizeTranscript(window.events)[0].steps).toMatchObject([{ summary: '运行 ls', output: 'partial', status: 'running' }]);
    poll({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'a', toolName: 'bash', content: 'files' } }, 200);
    poll(snapshot, 200);
    poll(assistant({ type: 'text', text: 'Next' }, read('b')), 300);
    poll(result('b'), 400);
    expect(window.events.every(event => !event.provisional)).toBe(true);
    expect(transcriptBlocks(normalizeTranscript(window.events, window.offsets))).toMatchObject([
      { kind: 'tools', units: [{ steps: [{ id: 'a', summary: '运行 ls', output: 'files', status: 'done' }] }] },
      { kind: 'message', message: { text: 'Next' } },
      { kind: 'tools', units: [{ steps: [{ id: 'b', summary: 'b.md', status: 'done' }] }] },
    ]);
  });

  it('waits for live call arguments and pairs them with an update before the next reply', () => {
    const update = { type: 'tool_execution_update', toolCallId: 'a', toolName: 'read', partialResult: { content: 'first' }, provisional: true };
    const tail = fromTail(page([update], [101], 100));
    expect(tail.liveCursor).toBe(100);
    expect(normalizeTranscript(tail.events)).toEqual([]);
    const snapshot = { ...assistant(read('a')), type: 'message_update', provisional: true };
    const next = appendLive(tail, page([snapshot, update], [100, 101], 100), tail.liveCursor);
    expect(normalizeTranscript(next.events)[0].steps).toMatchObject([{ summary: 'a.md', output: 'first', status: 'running' }]);
    const thinking = { ...assistant(thought('Next')), type: 'message_update', provisional: true };
    const stored = appendLive(next, page([assistant(read('a')), thinking], [100, 200], 200), next.liveCursor);
    expect(normalizeTranscript(stored.events)[0].steps).toMatchObject([{ summary: 'a.md', status: 'done' }]);
  });

  it('keeps results with their calls across text, out-of-order updates and the next turn', () => {
    const update = { type: 'tool_execution_update', toolCallId: 'b', toolName: 'read', args: {}, partialResult: { content: 'late' } };
    const events = [assistant(read('a')), result('b', true), assistant({ type: 'text', text: 'Check' }, read('b'), read('c'), read('d')),
      update, result('a'), result('d')];
    const [first, second] = normalizeTranscript(events);
    expect(first.steps).toMatchObject([{ id: 'a', summary: 'a.md', status: 'done', output: 'result' }]);
    expect(second.steps).toMatchObject([
      { id: 'b', summary: 'b.md', status: 'error', output: 'result' },
      { id: 'c', summary: 'c.md', status: 'running' },
      { id: 'd', summary: 'd.md', status: 'done' },
    ]);
    expect(normalizeTranscript([...events, text('Finished')])[1].steps[1].status).toBe('done');
  });

  it('pairs cross-window tools and preserves the keys for messages already in the tail', () => {
    const tail = fromTail(page([result('tool', true), text('continued')], [20, 30], 50));
    const [standalone, continued] = normalizeTranscript(tail.events, tail.offsets);
    expect(standalone.steps[0]).toMatchObject({ id: 'tool', status: 'error' });
    const merged = prependOlder(tail, page([text('opening'), call('tool')], [0, 10], 20));
    const [opening, next] = normalizeTranscript(merged.events, merged.offsets);
    expect(opening.steps).toMatchObject([{ id: 'tool', summary: 'guide.md', output: 'result', status: 'error', startedAt: 1000, endedAt: 1400 }]);
    expect(next.key).toBe(continued.key);
  });

  it('separates tool runs at progress messages and marks only the run before the answer as answered', () => {
    const events = [
      assistant({ type: 'text', text: 'Inspect' }, read('a')), result('a'),
      assistant(read('b')), result('b'), assistant(read('c')), result('c'),
      assistant(thought('Review changes'), { type: 'text', text: 'Verify' }, read('d')), result('d'),
      text('Done'),
    ];
    expect(transcriptBlocks(normalizeTranscript(events))).toMatchObject([
      { kind: 'message', message: { text: 'Inspect', steps: [] } },
      { kind: 'tools', answered: false, units: [{ steps: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] }] },
      { kind: 'message', message: { text: 'Verify', thoughts: [], steps: [] } },
      { kind: 'tools', answered: true, units: [{ thought: { text: 'Review changes' }, steps: [{ id: 'd' }] }] },
      { kind: 'message', message: { text: 'Done' } },
    ]);
  });

  it('groups each thought with subsequent tools up to the final answer, including thoughts in the same message', () => {
    const events = [text('Opening'), ...run, assistant(read('c'), thought('Check'), read('d')), assistant(thought('Conclusion'), { type: 'text', text: 'Answer' })];
    const offsets = events.map((_, i) => i + 10);
    const blocks = transcriptBlocks(normalizeTranscript(events, offsets));
    expect(blocks).toMatchObject([
      { kind: 'message', message: { text: 'Opening' } },
      { kind: 'tools', answered: true, units: [
        { thought: { text: 'First check' }, steps: [{ id: 'a', output: 'result' }] },
        { thought: { text: 'Second check' }, steps: [{ id: 'b', output: 'result' }, { id: 'c' }] },
        { thought: { text: 'Check' }, steps: [{ id: 'd' }] },
        { thought: { text: 'Conclusion' }, steps: [] },
      ] },
      { kind: 'message', message: { text: 'Answer', thoughts: [], steps: [] } },
    ]);
    const older = transcriptBlocks(normalizeTranscript([text('Earlier', 'user'), ...events], [0, ...offsets]));
    expect(older[2].key).toBe(blocks[1].key);
  });

  it('merges adjacent thoughts within a message, stopping at body text', () => {
    const events = [assistant(thought('One'), thought('Two'), { type: 'text', text: 'Progress' }, thought('Three'))];
    expect(transcriptBlocks(normalizeTranscript(events))).toMatchObject([
      { kind: 'tools', units: [{ thought: { text: 'One\n\nTwo' }, steps: [] }, { thought: { text: 'Three' }, steps: [] }] },
      { kind: 'message', message: { text: 'Progress' } },
    ]);
  });

  it('keeps the first offset, time span and live state across thought-only messages', () => {
    const events = [
      assistant({ ...thought('One'), startedAt: 10, endedAt: 20 }),
      assistant({ ...thought('Two'), startedAt: 30, endedAt: 40 }),
      { ...assistant(thought('Three')), type: 'message_update', provisional: true },
    ];
    expect(transcriptBlocks(normalizeTranscript(events, [100, 200, 300]))).toMatchObject([
      { kind: 'tools', units: [{ thought: { text: 'One\n\nTwo\n\nThree', offset: 100, startedAt: 10, endedAt: 40, thinking: true }, steps: [] }] },
    ]);
  });

  it('attaches the whole merged thought to the next tool and starts fresh after the call', () => {
    const events = [assistant(thought('One')), assistant(thought('Two'), thought('Three'), read('a'), thought('Four'), read('b'))];
    expect(transcriptBlocks(normalizeTranscript(events))).toMatchObject([{ kind: 'tools', units: [
      { thought: { text: 'One\n\nTwo\n\nThree' }, steps: [{ id: 'a' }] },
      { thought: { text: 'Four' }, steps: [{ id: 'b' }] },
    ] }]);
  });

  it('adds the prepended height to the anchor and uses the inclusive 48px sticky threshold', () => {
    expect(anchorAfterPrepend({ scrollTop: 200, scrollHeight: 800 }, 1300)).toBe(700);
    expect(isNearBottom({ scrollTop: 452, scrollHeight: 1000, clientHeight: 500 })).toBe(true);
    expect(isNearBottom({ scrollTop: 451, scrollHeight: 1000, clientHeight: 500 })).toBe(false);
  });
});

describe('Ticket Transcript inspector', () => {
  let dir: string, log: string, host: HTMLDivElement, root: Root, cache: QueryClient;
  let rpc: RpcRouter, service: TicketRouterService, runtime: PiRuntimeService;
  let key: string;
  let observe: () => void;
  let deferTail: ReturnType<typeof Promise.withResolvers<void>>;
  let deferOlder: ReturnType<typeof Promise.withResolvers<void>>;
  const todoId = '0123abcd';
  const sessionId = `router-${todoId}-1`;
  const status = (value: 'running' | 'completed') => TicketBoard.run(dir, false, board => board.updateSession(key, { sessionId, status: value }, 'router'));
  const request = vi.fn(async (method: string, params: unknown) => {
    if (method === 'ticket.session.events') {
      const { direction, cursor } = params as { direction: string; cursor?: number };
      if (direction === 'backward') await (cursor === undefined ? deferTail.promise : deferOlder.promise);
    }
    return rpc.invoke(method, params ?? {});
  });
  const api = createWorkspaceBridge((method, params) => request(method, params) as Promise<WorkspaceResult<typeof method>>);
  const reads = () => request.mock.calls.filter(([method]) => method === 'ticket.session.events').map(([, params]) => params);
  const eventually = (check: () => void) => vi.waitFor(async () => {
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    check();
  }, { timeout: 4000 });
  const jump = () => host.querySelector<HTMLButtonElement>('button[aria-label$="回到底部"]')!;

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    request.mockClear();
    deferTail = Promise.withResolvers<void>();
    deferOlder = Promise.withResolvers<void>();
    dir = await mkdtemp(join(tmpdir(), '.transcript-'));
    vi.stubEnv('WRENYARD_STATE_HOME', dir);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    vi.stubGlobal('IntersectionObserver', class {
      constructor(callback: IntersectionObserverCallback) {
        observe = () => callback([{ isIntersecting: true } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
      }
      observe() {}
      disconnect() {}
    });
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
    runtime = new PiRuntimeService({ readConfig });
    service = new TicketRouterService(dir, readConfig, await fixedBudget(), runtime);
    rpc = new RpcRouter();
    registerTicketHandlers(rpc, service, runtime, readConfig);
    ({ key } = await api.ticket.create({ title: 'Verify export', status: 'todo', project: 'sample' }));
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: todoId, branch: 'sample', worktree_id: 'sample-tree' });
      board.addSession(key, { sessionId, kind: 'router-worker', model: 'fake/worker', status: 'running' }, 'router');
    });
    log = workerEventsCopy(key, todoId, 1);
    await mkdir(dirname(log), { recursive: true });
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    host = document.body.appendChild(document.createElement('div'));
    root = createRoot(host);
  });

  afterEach(async () => {
    deferTail.resolve();
    deferOlder.resolve();
    await act(() => root.unmount());
    host.remove();
    setLightboxState(null);
    vi.restoreAllMocks();
    cache.clear();
    vi.useRealTimers();
    await service.stop();
    await runtime.shutdown();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(dir, { recursive: true, force: true });
  });

  async function mount() {
    await act(() => root.render(<QueryClientProvider client={cache}>
      <TicketSessionInspector api={api} generation={1} ticketKey={key} sessionId={sessionId} />
    </QueryClientProvider>));
    const viewport = host.querySelector<HTMLDivElement>('[role="log"]')!;
    let top = 0;
    let height = 1000;
    const renderedHeight = () => height + (viewport.textContent?.includes('Earlier 0') ? 500 : 0);
    Object.defineProperties(viewport, {
      clientHeight: { value: 500 }, scrollHeight: { get: renderedHeight },
      scrollTop: { get: () => top, set: value => { top = Math.min(value, renderedHeight() - 500); } },
      scrollTo: { value: (options: ScrollToOptions) => { viewport.scrollTop = options.top!; viewport.dispatchEvent(new Event('scroll')); } },
    });
    await act(() => deferTail.resolve());
    return { viewport, resize: (value: number) => { height = value; } };
  }

  const groupButton = () => host.querySelector<HTMLButtonElement>('[data-slot="tool-run"] button[aria-expanded]')!;
  async function openUnit(index = 0) {
    await eventually(() => expect(groupButton()).not.toBeNull());
    await act(() => groupButton().click());
    const rows = groupButton().closest('article')!.querySelectorAll<HTMLButtonElement>('button[aria-expanded]');
    await act(() => rows[index + 1].click());
  }

  it('opens at the tail in one read, prepends once per request, and renders the session start and failed group', async () => {
    status('completed');
    const earlier = jsonl(Array.from({ length: 10 }, (_, i) => text(`Earlier ${i}`, 'user')));
    const recent = jsonl([...Array.from({ length: 113 }, (_, i) => text(`Recent ${i}`, 'user')), text('Latest answer'),
      call('a'), result('a'), call('b'), result('b', true), call('c'), result('c')]);
    await writeFile(log, earlier + recent);
    const { viewport } = await mount();
    await eventually(() => expect(viewport.textContent).toContain('Latest answer'));
    expect(viewport.scrollTop).toBe(500);
    expect(reads()).toEqual([{ key, sessionId, direction: 'backward', view: 'transcript' }]);
    expect(viewport.textContent).not.toMatch(/Earlier 0|事件分页|上一页|下一页|跟随最新/);
    const group = groupButton();
    expect(group.getAttribute('aria-expanded')).toBe('false');
    expect(group.textContent).toContain('1 失败');
    await openUnit();
    expect(group.textContent).toContain('1 失败');
    expect(host.querySelector('button:has([data-status-dot].bg-destructive)')?.textContent).toContain('失败');
    viewport.scrollTop = 100;
    await act(() => { observe(); observe(); });
    expect(reads()).toHaveLength(2);
    expect(reads().at(-1)).toEqual({ key, sessionId, direction: 'backward', view: 'transcript', cursor: Buffer.byteLength(earlier) });
    await act(() => { observe(); deferOlder.resolve(); });
    await eventually(() => expect(viewport.textContent).toContain('已到最早记录'));
    expect(viewport.scrollTop).toBe(600);
    expect(reads()).toHaveLength(2);
    expect(group.getAttribute('aria-expanded')).toBe('true');
  });

  it('opens a completed round, then thoughts and tool details independently, retaining state across history loads', async () => {
    status('completed');
    await writeFile(log, jsonl([
      ...Array.from({ length: 120 }, (_, i) => text(`Earlier ${i}`, 'user')),
      { ...text('Opening', 'user'), timestamp: 1000 }, ...run, { ...text('Answer'), timestamp: 121000 }, assistant(thought('Short run'), read('c')), result('c'),
    ]));
    const { viewport } = await mount();
    const buttons = () => [...viewport.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')];
    await eventually(() => expect(buttons()[0]?.textContent).toBe('已工作 2 分钟'));
    const group = buttons()[0];
    expect(group.getAttribute('aria-expanded')).toBe('false');
    expect(buttons().map(button => button.textContent)).toEqual(['已工作 2 分钟', '已工作 0 秒']);
    await act(() => group.click());
    expect(buttons().map(button => button.textContent)).toEqual(['已工作 2 分钟', '查看 1 个文件', '查看 1 个文件', '已工作 0 秒']);
    await act(() => buttons()[1].click());
    const rows = buttons().slice(1, -1);
    expect(rows.map(row => row.textContent)).toEqual(['查看 1 个文件', '思考了 11 字', '查看 a.md', '查看 1 个文件']);
    expect(viewport.querySelector('pre')).toBeNull();
    await act(() => rows[1].click());
    expect(viewport.textContent).toContain('First check');
    expect(viewport.textContent).not.toContain('Second check');
    await act(() => rows[2].click());
    expect(viewport.querySelector('[aria-label="工具参数"]')?.textContent).toContain('a.md');
    expect(viewport.querySelector('[aria-label="工具输出"]')?.textContent).toBe('result');
    await act(() => group.click());
    viewport.scrollTop = 100;
    await act(() => { observe(); deferOlder.resolve(); });
    await eventually(() => expect(viewport.textContent).toContain('Earlier 0'));
    expect(buttons()[0]).toBe(group);
    expect(group.getAttribute('aria-expanded')).toBe('false');
    expect(viewport.scrollTop).toBe(600);
  });

  it('loads clipped thoughts at their original offsets only when expanded and keeps the full path in a tooltip', async () => {
    status('completed');
    const reasoning = 'x'.repeat(33000) + 'end of thought';
    const more = 'y'.repeat(33000) + 'end of next thought';
    const path = 'src/components/guide.md';
    const opening = jsonl([text('Check', 'user'), { type: 'message_start', message: { role: 'assistant', content: [] } }]);
    const first = jsonl([assistant(thought('First'), thought(reasoning))]);
    await writeFile(log, opening + first + jsonl([
      assistant(thought(more), thought('Last'), { ...read('guide'), arguments: { path, limit: 25 } }), result('guide'),
    ]));
    const { viewport } = await mount();
    await openUnit();
    expect(viewport.textContent).toContain('查看 guide.md#L1-25');
    expect(viewport.textContent).not.toContain(path);
    expect(viewport.querySelector(`[title="${path}"]`)?.textContent).toBe('查看 guide.md');
    expect(reads()).toHaveLength(1);
    const trigger = [...viewport.querySelectorAll('button')].find(row => row.textContent?.startsWith('思考了'))!;
    await act(() => trigger.click());
    await eventually(() => {
      expect(viewport.textContent).toContain(reasoning);
      expect(viewport.textContent).toContain(more);
    });
    expect(viewport.textContent).toContain('First');
    expect(viewport.textContent).toContain('Last');
    expect(reads().slice(1)).toMatchObject([
      { view: 'raw', limit: 1, cursor: Buffer.byteLength(opening) },
      { view: 'raw', limit: 1, cursor: Buffer.byteLength(opening + first) },
    ]);
  });

  it('shows live status only on the latest tool run after a progress message', async () => {
    await writeFile(log, jsonl([
      assistant({ type: 'text', text: 'Inspect' }, read('a')), result('a'),
      assistant({ type: 'text', text: 'Verify' }, read('b')),
    ]));
    const { viewport } = await mount();
    await eventually(() => expect([...viewport.querySelectorAll('[data-slot="tool-run"]')].map(row => row.textContent))
      .toEqual(['已工作 0 秒', '查看 b.md']));
    expect(viewport.querySelectorAll('.transcript-live-title')).toHaveLength(1);
  });

  it('follows the last tool run grouping while thinking streams and the next reply arrives', async () => {
    const thinking = assistant(thought('**First**\n**Checking**\nMore details'));
    await writeFile(log, jsonl([text('Opening'), ...run, { ...thinking, type: 'message_update' }]));
    const { viewport } = await mount();
    await eventually(() => expect(groupButton()?.textContent).toBe('Checking'));
    const group = groupButton();
    expect(group.getAttribute('aria-expanded')).toBe('false');
    expect(group.querySelector('.transcript-live-title')).not.toBeNull();
    await appendFile(log, jsonl([assistant(thought('Checking'), read('c'))]));
    await eventually(() => expect(group.textContent).toBe('查看 c.md'));
    await openUnit();
    expect(group.textContent).toBe('正在工作…');
    expect(group.querySelector('.transcript-live-title')).toBeNull();
    await appendFile(log, jsonl([assistant(thought('Checking'), { type: 'text', text: 'Final answer' })]));
    await eventually(() => expect(viewport.textContent).toContain('Final answer'));
    expect(group.getAttribute('aria-expanded')).toBe('true');
    expect(group.closest('li')?.nextElementSibling?.textContent).toBe('Final answer');
    expect(group.textContent).toContain('正在工作…');
    status('completed');
    await act(() => cache.invalidateQueries({ queryKey: ['workspace', 1, 'ticket', key, 'sessions'] }));
    await eventually(() => expect(group.textContent).toBe('已工作 0 秒'));
    expect(group.getAttribute('aria-expanded')).toBe('true');
    expect(viewport.textContent).toContain('查看 a.md');
    await act(() => group.click());
    expect(group.textContent).toBe('已工作 0 秒');
    expect(group.querySelector('.transcript-live-title')).toBeNull();
  });

  // Source: Transcript layout and file change preview spec, sections 3 and 6.
  it('keeps transcript alignment across tool statuses and while thinking settles', async () => {
    const message = { role: 'assistant', content: [thought('Review'), thought('Consider the result')] };
    await writeFile(log, jsonl([call('a'), result('a'), call('b'), result('b', true), call('c'),
      { type: 'message_start', message: { role: 'assistant', content: [] } }, { type: 'message_update', message }]));
    const { viewport } = await mount();
    const buttons = () => [...viewport.querySelectorAll('button')];
    await openUnit();
    expect(buttons().some(button => button.textContent === '思考')).toBe(false);

    const rows = buttons().filter(button => button.textContent?.includes('guide.md'));
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('[data-status-dot]')).toBeNull();
    expect(rows[1].textContent).toContain('失败');
    expect(rows[1].querySelector('[data-status-dot].bg-destructive')).not.toBeNull();
    expect(rows[2].querySelector('[aria-label="执行中"][data-live]')).not.toBeNull();

    const thinking = buttons().find(button => button.textContent === '正在思考…')!;
    expect(thinking.querySelector('[data-status-dot][data-live]')).not.toBeNull();
    expect(thinking.children[1].textContent).toBe('正在思考…');
    await act(() => thinking.click());
    expect(viewport.textContent).toContain('Review');
    expect(viewport.textContent).toContain('Consider the result');
    await appendFile(log, jsonl([{ type: 'message_end', message }]));
    await eventually(() => {
      const settled = buttons().find(button => button.textContent === '思考了 27 字');
      expect(settled?.children[1].textContent).toBe('思考了 27 字');
      expect(settled?.querySelector('[data-status-dot]')).toBeNull();
      expect(settled?.querySelector('svg.lucide-brain')).not.toBeNull();
    });
  });

  const diff = () => host.querySelector('[aria-label="文件改动 Diff"]')!;
  const diffRows = () => [...diff().querySelectorAll('code')].map(code =>
    [...code.parentElement!.children].map(cell => cell.textContent));
  async function openTool(label: string) {
    const trigger = () => [...host.querySelectorAll('button[data-slot="collapsible-trigger"]')].find(button => button.textContent === label);
    await eventually(() => expect(trigger()).toBeDefined());
    await act(() => trigger()!.click());
  }

  it('loads only the expanded image result, opens the lightbox and embeds linked video evidence', async () => {
    status('completed');
    vi.spyOn(transport, 'mediaTarget').mockReturnValue({ target: { name: 'test', base: location.origin, route: 'local', token: '' } });
    const uri = `state://evidence/${key}/${todoId}/demo.mp4`;
    const sha256 = 'a'.repeat(64);
    const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
    const opening = jsonl([assistant({ ...read('image'), arguments: { path: 'preview.png' } },
      { type: 'toolCall', id: 'video', name: 'evidence_view', arguments: { id: uri } },
      { type: 'toolCall', id: 'cmd', name: 'bash', arguments: { summary: '检查结果', command: 'git status' } })]);
    await writeFile(log, opening + jsonl([
      { type: 'message_end', message: { role: 'toolResult', toolCallId: 'image', content: [
        { type: 'text', text: 'Preview' }, { type: 'image', mimeType: 'image/png', data }] } },
      { type: 'tool_execution_end', toolCallId: 'video', result: { content: uri } },
    ]));
    cache.setQueryData(['workspace', 1, 'ticket', key], { files: [{ uri, sha256, name: 'demo.mp4', mime: 'video/mp4' }] });
    await mount();
    await openUnit();
    const bash = [...host.querySelectorAll('button')].find(button => button.textContent === '检查结果');
    expect(bash?.querySelectorAll('svg')).toHaveLength(2);
    expect(host.querySelector('img,video')).toBeNull();
    expect(reads()).toHaveLength(1);
    await openTool('查看 preview.png');
    const src = `data:image/png;base64,${data}`;
    await eventually(() => expect(host.querySelector('img')?.src).toBe(src));
    expect(reads().at(-1)).toEqual({ key, sessionId, cursor: Buffer.byteLength(opening), direction: 'forward', view: 'raw', limit: 1 });
    expect(host.querySelector('[aria-label="工具输出"]')?.textContent).toBe('Preview');
    await act(() => host.querySelector('img')!.closest('button')!.click());
    expect(lightboxState()?.items).toEqual([{ name: 'preview.png', src }]);
    setLightboxState(null);
    await openTool('查看 preview.png');
    await openTool('查看 preview.png');
    await openTool('查看证据 demo.mp4');
    expect(host.querySelectorAll('video[controls]')).toHaveLength(1);
    expect(host.querySelector('video')?.getAttribute('src')).toBe(`/api/evidence/${key}/${sha256}`);
    expect(reads()).toHaveLength(2);
  });

  // Source: Transcript layout and file change preview spec, sections 4–6.
  it('renders the file change preview from a native Pi result without its call in the window', async () => {
    status('completed');
    const patch = [
      '--- sample.ts', '+++ sample.ts',
      '@@ -10,3 +10,4 @@', ' before', '--- old comment', '+// new comment', '+added', ' after',
      '@@ -90,2 +91,2 @@', ' unchanged', '-previous', '\\ No newline at end of file', '+next', '',
    ].join('\n');
    const native = join(dir, 'native-session.jsonl');
    const saved = workerFiles(key, todoId, 1).result_file;
    await writeFile(native, jsonl([{ type: 'message', message: {
      role: 'toolResult', toolCallId: 'edit-1', toolName: 'edit', isError: false,
      content: [{ type: 'text', text: 'Applied two edits' }], details: { patch },
    } }]));
    await mkdir(dirname(saved), { recursive: true });
    await writeFile(saved, JSON.stringify({ attempts: [{ pi_session_file: native }] }));
    await mount();
    await openUnit();
    await openTool('编辑+3 -2');

    expect(diffRows()).toEqual([
      ['10', '', 'before'], ['11', '−', '-- old comment'], ['11', '+', '// new comment'],
      ['12', '+', 'added'], ['13', '', 'after'], ['91', '', 'unchanged'],
      ['91', '−', 'previous'], ['92', '+', 'next'],
    ]);
    expect(diff().textContent).toMatch(/after⋯91unchanged/);
    expect(diff().textContent).toContain('文件末尾没有换行');
    expect(host.querySelector('[aria-label="工具输出"]')?.textContent).toBe('Applied two edits');
  });

  it('marks the failed file change preview as unapplied and keeps the error output', async () => {
    status('completed');
    await writeFile(log, jsonl([
      { ...call('edit'), toolName: 'edit', args: { path: 'sample.ts', edits: [{ oldText: 'old', newText: 'new' }, { oldText: '', newText: 'inserted' }] } },
      { ...result('edit', true), toolName: 'edit', result: { content: 'Could not find the original text' } },
    ]));
    await mount();
    await openUnit();
    await openTool('编辑 sample.ts+2 -1失败');
    expect(host.querySelector('button .tabular-nums .text-success')?.textContent).toBe('+2');
    expect(host.querySelector('button .tabular-nums .text-destructive')?.textContent).toBe('-1');

    expect(host.textContent).toContain('未生效的修改');
    expect(diffRows()).toEqual([['', '−', 'old'], ['', '+', 'new'], ['', '+', 'inserted']]);
    expect(diff().textContent).toContain('+new⋯+inserted');
    expect(host.querySelector('[aria-label="工具输出"]')?.textContent).toBe('Could not find the original text');
  });

  it('expands the file change preview for a 300-line write and identifies clipped content', async () => {
    status('completed');
    const lines = Array.from({ length: 300 }, (_, index) => `line ${index + 1}`);
    const write = (path: string, content: string) => ({ ...call(path), toolName: 'write', args: { path, content } });
    await writeFile(log, jsonl([
      write('sample.txt', `${lines.join('\n')}\n`), { ...result('sample.txt'), toolName: 'write' },
      write('clipped.txt', `${lines.join('\n')}\n${'x'.repeat(32 * 1024)}\nmissing end`), { ...result('clipped.txt'), toolName: 'write' },
    ]));
    await mount();
    await openUnit();
    await openTool('新建 sample.txt+300 -0');

    expect(host.textContent).toContain('写入内容');
    const expected = lines.map((line, index) => [String(index + 1), '+', line]);
    expect(diffRows()).toEqual(expected.slice(0, 200));
    const showAll = [...host.querySelectorAll('button')].find(button => button.textContent === '显示全部')!;
    await act(() => showAll.click());
    expect(diffRows()).toEqual(expected);
    expect(host.textContent).not.toContain('显示全部');

    await openTool('新建 sample.txt+300 -0');
    await openTool('新建 clipped.txt');
    expect(host.textContent).toMatch(/…\[已截断 \d+ KiB\]/);
    expect(diffRows()).toEqual(expected.slice(0, 200));
  });

  it('preserves the raw parameters when the file change preview cannot recognize the input', async () => {
    status('completed');
    const args = { path: 'sample.ts', edits: [{ oldText: 'old', newText: 'new' }, { unexpected: 'unknown change' }] };
    await writeFile(log, jsonl([
      { ...call('edit'), toolName: 'edit', args },
      { ...result('edit'), toolName: 'edit', result: { content: 'result', details: { patch: 'unknown format' } } },
    ]));
    await mount();
    await openUnit();
    await openTool('编辑 sample.ts');

    expect(diff()).toBeNull();
    expect(host.querySelector('[aria-label="工具参数"]')?.textContent).toBe(JSON.stringify(args, null, 2));
  });

  it('renders canonical icons, summaries, diff stats and grouped units for ACP tool calls', async () => {
    status('completed');
    await writeFile(log, jsonl([
      assistant(
        thought('Check repo'),
        { type: 'toolCall', id: 'r1', name: 'read_file', arguments: { Path: '/repo/src/a.ts', StartLine: 1, EndLine: 20 } },
        { type: 'toolCall', id: 'b1', name: 'run_command', arguments: { CommandLine: 'git status' } },
        { type: 'toolCall', id: 'e1', name: 'edit_file', arguments: { Path: '/repo/src/a.ts', Target: 'old', Replacement: 'a\nb' } },
        { type: 'toolCall', id: 'g1', name: 'grep_search', arguments: { Query: 'toolIcons' } },
      ),
      { ...result('r1'), toolName: 'read_file' },
      { ...result('b1'), toolName: 'run_command' },
      { ...result('e1'), toolName: 'edit_file' },
      { ...result('g1'), toolName: 'grep_search' },
      text('All done'),
    ]));
    const { viewport } = await mount();
    await openUnit();
    expect(viewport.textContent).toContain('查看 1 个文件、运行 1 条命令、编辑 1 个文件、搜索 1 次');
    expect(viewport.textContent).not.toContain('调用 ');
    expect(viewport.textContent).toContain('查看 a.ts#L1-20');
    expect(viewport.textContent).toContain('查看 git 状态');
    expect(viewport.textContent).toContain('编辑 a.ts+2 -1');
    expect(viewport.textContent).toContain('搜索 toolIcons');
    expect(viewport.querySelector('svg.lucide-wrench')).toBeNull();
    expect(viewport.querySelector('svg.lucide-file-text')).not.toBeNull();
    expect(viewport.querySelector('svg.lucide-square-terminal')).not.toBeNull();
    expect(viewport.querySelector('svg.lucide-file-pen')).not.toBeNull();
    expect(viewport.querySelector('svg.lucide-search')).not.toBeNull();
  });

  it('sticks to new replies at the bottom and counts replies while reading above it', async () => {
    await writeFile(log, jsonl([text('First reply')]));
    const { viewport, resize } = await mount();
    await eventually(() => expect(viewport.textContent).toContain('正在工作…'));
    expect(viewport.scrollTop).toBe(500);
    resize(1100);
    await appendFile(log, jsonl([text('Second reply')]));
    await eventually(() => expect(viewport.textContent).toContain('Second reply'));
    expect(viewport.scrollTop).toBe(600);
    await act(() => { viewport.scrollTop = 50; viewport.dispatchEvent(new Event('scroll')); });
    resize(1200);
    await appendFile(log, jsonl([text('Third reply')]));
    await eventually(() => expect(jump().textContent).toContain('1 条新内容'));
    expect(viewport.scrollTop).toBe(50);
    await act(() => jump().click());
    expect(viewport.scrollTop).toBe(700);
    expect(jump().getAttribute('aria-hidden')).toBe('true');
    await appendFile(log, jsonl([text('Final reply')]));
    status('completed');
    await act(() => cache.invalidateQueries({ queryKey: ['workspace', 1, 'ticket', key, 'sessions'] }));
    await eventually(() => {
      expect(viewport.textContent).toContain('Final reply');
      expect(viewport.textContent).not.toContain('正在工作…');
    });
  }, 12_000);

  it('renders expected interruptions as neutral dividers and keeps real errors in alert notices', async () => {
    status('completed');
    await writeFile(log, jsonl([
      call('a'), result('a'),
      { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted' } },
      { type: 'agent_end', aborted: true },
      { type: 'agent_start' },
      text('Resumed after restart'),
      { type: 'agent_end', aborted: true },
    ]));
    const { viewport } = await mount();
    await eventually(() => expect(viewport.textContent).toContain('Resumed after restart'));

    const dividers = [...viewport.querySelectorAll('[data-slot="interrupted"]')];
    expect(dividers.map(row => row.textContent)).toEqual(['会话已中断并续跑', '会话已停止']);
    expect(viewport.textContent).not.toContain('会话已中止');
    expect(viewport.querySelector('.text-destructive')).toBeNull();
    expect(viewport.querySelector('svg.lucide-circle-alert')).toBeNull();

    status('running');
    await act(() => cache.invalidateQueries({ queryKey: ['workspace', 1, 'ticket', key, 'sessions'] }));
    await eventually(() => {
      expect([...viewport.querySelectorAll('[data-slot="interrupted"]')].map(row => row.textContent))
        .toEqual(['会话已中断并续跑', '会话已中断并续跑']);
    });

    await appendFile(log, jsonl([
      { type: 'agent_start' },
      { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'aborted', errorMessage: 'upstream 503' } },
      { type: 'agent_start' },
      { type: 'message_end', message: { role: 'assistant', content: [], stopReason: 'error' } },
    ]));
    status('completed');
    await act(() => cache.invalidateQueries({ queryKey: ['workspace', 1, 'ticket', key, 'sessions'] }));
    await eventually(() => {
      const notices = [...viewport.querySelectorAll('p.text-destructive')];
      expect(notices.map(node => node.textContent)).toEqual(['upstream 503', '会话出错']);
    });
    expect(viewport.querySelectorAll('svg.lucide-circle-alert')).toHaveLength(2);
    expect([...viewport.querySelectorAll('[data-slot="interrupted"]')].map(row => row.textContent))
      .toEqual(['会话已中断并续跑', '会话已中断并续跑']);
  });

  it('pins the step checklist to the bottom, toggles expand/collapse, auto-collapses on finish, and filters plan tools from body', async () => {
    await writeFile(log, jsonl([
      assistant(
        thought('Plan work'),
        { type: 'toolCall', id: 's1', name: 'update_steps', arguments: { steps: [
          { title: 'Inspect codebase', status: 'done' },
          { title: 'Build checklist bar', status: 'in_progress' },
          { title: 'Check skipped step', status: 'skipped' },
          { title: 'Handle failure state', status: 'failed' },
          { title: 'Run final tests', status: 'pending' },
        ] } },
        read('a'),
      ),
      { ...result('s1'), toolName: 'update_steps' },
      result('a'),
      assistant(
        { type: 'toolCall', id: 's2', name: 'TodoWrite', arguments: { todos: [
          { content: 'Inspect codebase', status: 'completed' },
          { content: 'Build checklist bar', status: 'in_progress' },
          { content: 'Check skipped step', status: 'skipped' },
          { content: 'Handle failure state', status: 'failed' },
          { content: 'Run final tests', status: 'pending' },
        ] } },
      ),
      { ...result('s2'), toolName: 'TodoWrite' },
      text('Working through the checklist'),
    ]));
    const { viewport } = await mount();
    await eventually(() => expect(host.querySelector('[data-slot="plan-bar"]')).not.toBeNull());

    // Body tool groups exclude update_steps / TodoWrite / update_plan.
    await openUnit();
    expect(viewport.textContent).toContain('查看 1 个文件');
    expect(viewport.textContent).not.toContain('update_steps');
    expect(viewport.textContent).not.toContain('TodoWrite');
    expect(viewport.textContent).not.toContain('调用 ');

    // Collapsed by default: single line with current step + count.
    const bar = () => host.querySelector('[data-slot="plan-bar"]')!;
    const toggle = () => bar().querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(toggle().getAttribute('aria-expanded')).toBe('false');
    expect(toggle().textContent).toContain('Build checklist bar');
    expect(bar().querySelector('[data-slot="plan-count"]')?.textContent).toBe('1/5');
    expect(bar().querySelector('ol[aria-label="待办清单"]')).toBeNull();

    // Clicking expands the full checklist upward with all 5 status indicators.
    await act(() => toggle().click());
    expect(toggle().getAttribute('aria-expanded')).toBe('true');
    const items = [...bar().querySelectorAll('ol[aria-label="待办清单"] > li')];
    expect(items).toHaveLength(5);
    expect(items.map(item => item.getAttribute('data-step-status'))).toEqual(['done', 'in_progress', 'skipped', 'failed', 'pending']);

    // Finishing all steps via ACP plan_update and settling the session auto-collapses to "全部待办已完成".
    await appendFile(log, jsonl([
      {
        type: 'plan_update',
        steps: [
          { title: 'Inspect codebase', status: 'done' },
          { title: 'Build checklist bar', status: 'done' },
          { title: 'Check skipped step', status: 'done' },
          { title: 'Handle failure state', status: 'done' },
          { title: 'Run final tests', status: 'done' },
        ],
      },
    ]));
    await eventually(() => expect(bar().querySelector('[data-slot="plan-count"]')?.textContent).toBe('5/5'));
    status('completed');
    await act(() => cache.invalidateQueries({ queryKey: ['workspace', 1, 'ticket', key, 'sessions'] }));
    await eventually(() => expect(toggle().getAttribute('aria-expanded')).toBe('false'));
    expect(toggle().textContent).toContain('全部待办已完成');
  });

  it('omits the bottom step bar when a session has no plan updates', async () => {
    status('completed');
    await writeFile(log, jsonl([text('Plain answer')]));
    await mount();
    await eventually(() => expect(host.textContent).toContain('Plain answer'));
    expect(host.querySelector('[data-slot="plan-bar"]')).toBeNull();
  });
});
