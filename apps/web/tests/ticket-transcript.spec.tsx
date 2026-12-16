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
    expect(normalizeTranscript(window.events)[0].steps).toMatchObject([{ summary: 'ls', output: 'partial', status: 'running' }]);
    poll({ type: 'message_end', message: { role: 'toolResult', toolCallId: 'a', toolName: 'bash', content: 'files' } }, 200);
    poll(snapshot, 200);
    poll(assistant({ type: 'text', text: 'Next' }, read('b')), 300);
    poll(result('b'), 400);
    expect(window.events.every(event => !event.provisional)).toBe(true);
    expect(transcriptBlocks(normalizeTranscript(window.events, window.offsets))).toMatchObject([
      { kind: 'message', message: { text: 'Next' } },
      { kind: 'tools', units: [{ steps: [{ id: 'a', summary: 'ls', output: 'files', status: 'done' },
        { id: 'b', summary: 'b.md', status: 'done' }] }] },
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
    const thoughts = transcriptBlocks(normalizeTranscript(['One', 'Two', 'Three'].map(value => assistant(thought(value)))));
    expect(thoughts).toMatchObject([{ kind: 'tools', answered: false, units: ['One', 'Two', 'Three'].map(text => ({ thought: { text } })) }]);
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
    const group = viewport.querySelector<HTMLButtonElement>('button[aria-expanded]')!;
    expect(group.getAttribute('aria-expanded')).toBe('true');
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
    expect(buttons().map(button => button.textContent)).toEqual(['已工作 2 分钟', '已工作 0 秒', '查阅 1 个文件', '思考 · 约 9 字', '查阅c.md']);
    await act(() => group.click());
    const rows = [...group.closest('article')!.querySelectorAll<HTMLButtonElement>('button[aria-expanded]')].slice(1);
    expect(rows.map(row => row.textContent)).toEqual(['查阅 1 个文件', '思考 · 约 11 字', '查阅a.md', '查阅 1 个文件', '思考 · 约 12 字', '查阅b.md']);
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

  it('loads a clipped thought at its original offset only when expanded and keeps the full path in a tooltip', async () => {
    status('completed');
    const reasoning = 'x'.repeat(33000) + 'end of thought';
    const path = 'src/components/guide.md';
    const opening = jsonl([text('Check', 'user'), { type: 'message_start', message: { role: 'assistant', content: [] } }]);
    await writeFile(log, opening + jsonl([assistant(thought('First'), thought(reasoning), { ...read('guide'), arguments: { path, limit: 25 } }), result('guide')]));
    const { viewport } = await mount();
    await eventually(() => expect(viewport.textContent).toContain('查阅guide.md#L1-25'));
    expect(viewport.textContent).not.toContain(path);
    expect(viewport.querySelector(`[title="${path}"]`)?.textContent).toBe('guide.md');
    expect(reads()).toHaveLength(1);
    const triggers = [...viewport.querySelectorAll('button')].filter(row => row.textContent?.startsWith('思考 ·'));
    await act(() => triggers[1].click());
    await eventually(() => expect(viewport.textContent).toContain(reasoning));
    expect(reads().at(-1)).toMatchObject({ view: 'raw', limit: 1, cursor: Buffer.byteLength(opening) });
  });

  it('follows the last tool run grouping while thinking streams and the next reply arrives', async () => {
    const thinking = assistant(thought('Checking'));
    await writeFile(log, jsonl([text('Opening'), ...run, { ...thinking, type: 'message_update' }]));
    const { viewport } = await mount();
    await eventually(() => expect(viewport.textContent).toContain('正在思考…'));
    const group = viewport.querySelector('button[aria-expanded]')!;
    expect(group.getAttribute('aria-expanded')).toBe('true');
    expect(group.closest('article')?.textContent).toContain('正在思考…');
    await appendFile(log, jsonl([assistant(thought('Checking'), { type: 'text', text: 'Final answer' })]));
    await eventually(() => expect(viewport.textContent).toContain('Final answer'));
    expect(group.getAttribute('aria-expanded')).toBe('true');
    expect(group.closest('li')?.nextElementSibling?.textContent).toBe('Final answer');
    expect(group.textContent).toContain('正在工作…');
    status('completed');
    await act(() => cache.invalidateQueries({ queryKey: ['workspace', 1, 'ticket', key, 'sessions'] }));
    await eventually(() => expect(group.getAttribute('aria-expanded')).toBe('false'));
  });

  // Source: Transcript layout and file change preview spec, sections 3 and 6.
  it('keeps transcript alignment across tool statuses and while thinking settles', async () => {
    const thought = { role: 'assistant', content: [{ type: 'thinking', thinking: 'Consider the result' }] };
    await writeFile(log, jsonl([call('a'), result('a'), call('b'), result('b', true), call('c'),
      { type: 'message_start', message: { role: 'assistant', content: [] } }, { type: 'message_update', message: thought }]));
    const { viewport } = await mount();
    const buttons = () => [...viewport.querySelectorAll('button')];
    await eventually(() => expect(viewport.textContent).toContain('正在思考…'));

    const rows = buttons().filter(button => button.textContent?.includes('guide.md'));
    expect(rows).toHaveLength(3);
    expect(rows[0].querySelector('[data-status-dot]')).toBeNull();
    expect(rows[1].textContent).toContain('失败');
    expect(rows[1].querySelector('[data-status-dot].bg-destructive')).not.toBeNull();
    expect(rows[2].querySelector('[aria-label="执行中"][data-live]')).not.toBeNull();

    const thinking = buttons().find(button => button.textContent === '正在思考…')!;
    expect(thinking.children[0].querySelector('[data-status-dot][data-live]')).not.toBeNull();
    expect(thinking.querySelectorAll('[data-status-dot], svg.lucide-brain')).toHaveLength(1);
    expect(thinking.children[1].textContent).toBe('正在思考…');
    const slotClass = thinking.children[0].className;
    await appendFile(log, jsonl([{ type: 'message_end', message: thought }]));
    await eventually(() => {
      const settled = buttons().find(button => button.textContent?.startsWith('思考 ·'));
      expect(settled?.children[0].querySelector('svg.lucide-brain')).toBeTruthy();
      expect(settled?.children[0].className).toBe(slotClass);
      expect(settled?.children[1].textContent).toMatch(/^思考 ·/);
      expect(settled?.querySelector('[data-status-dot]')).toBeNull();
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
    await openTool('编辑sample.ts+2 -1失败');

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
    await openTool('新建sample.txt+300 -0');

    expect(host.textContent).toContain('写入内容');
    const expected = lines.map((line, index) => [String(index + 1), '+', line]);
    expect(diffRows()).toEqual(expected.slice(0, 200));
    const showAll = [...host.querySelectorAll('button')].find(button => button.textContent === '显示全部')!;
    await act(() => showAll.click());
    expect(diffRows()).toEqual(expected);
    expect(host.textContent).not.toContain('显示全部');

    await openTool('新建sample.txt+300 -0');
    await openTool('新建clipped.txt');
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
    await openTool('编辑sample.ts');

    expect(diff()).toBeNull();
    expect(host.querySelector('[aria-label="工具参数"]')?.textContent).toBe(JSON.stringify(args, null, 2));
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
});
