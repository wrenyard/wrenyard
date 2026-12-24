// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// L3 half of board-and-inbox.spec.tsx: these tests start real child processes (sh, ps). The in-process cases stay in
// board-and-inbox.spec.tsx. docs/development.md describes the test tiers.
// Source: Desktop V2 Spec 05, Jira board and review inbox.
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Storage } from 'happy-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    ChannelStore,
    ChannelTicketBridge,
    PiRuntimeService,
    RouterStateStore,
    RpcRouter,
    TicketBoard,
    TicketRouterService,
    fixedBudget,
    normalizeWrenyardServiceConfig,
    registerChannelHandlers,
    registerProjectHandlers,
    registerTicketHandlers,
    renderTerminalPng, reviewIntentHash
} from '../../../tests/spec/_web-daemon';
import { ticketArtifacts } from '../src/ticket-evidence';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { closeSidePanel, useSidePanelState } from '../src/renderer/lib/side-panel';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { ChannelReviewCard, TicketReviewCard } from '../src/renderer/pages/tickets/TicketReviewCard';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { groupWork, isWorkDecision } from '../src/renderer/pages/board/model';

let dir: string;
let service: TicketRouterService;
let channels: ChannelStore;
let rpc: RpcRouter;
let cache: QueryClient;
const request = <T,>(method: string, params: unknown) => rpc.invoke(method, params) as Promise<T>;
const api = createWorkspaceBridge((method, params) => request<WorkspaceResult<typeof method>>(method, params ?? {}));
const { ticket } = api;
let root: Root | undefined;
const generation = 4;

beforeEach(async ({ onTestFinished }) => {
  vi.stubGlobal('localStorage', new Storage());
  onTestFinished(() => vi.unstubAllGlobals());
  dir = await mkdtemp(join(await realpath(tmpdir()), 'board-and-inbox-'));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  onTestFinished(() => vi.unstubAllEnvs());
  const model = join(dir, 'model.mjs');
  await writeFile(model, `#!${process.execPath}
const prompt = process.argv.at(-1);
const instruction = prompt.startsWith('[ticket-trigger-batch ') && JSON.parse(prompt.split('\\n')[1]).triggers.find(trigger => trigger.instruction)?.instruction;
if (instruction) {
  const { kind, text } = instruction;
  const name = kind === 'approve' ? 'ticket_deliver' : kind === 'rework' ? 'ticket_rework' : undefined;
  if (name) {
    const response = await fetch(process.env.WRENYARD_BOT_TOOL_URL, { method: 'POST',
      headers: { authorization: process.env.WRENYARD_BOT_TOOL_TOKEN },
      body: JSON.stringify({ id: name, name, arguments: JSON.stringify(kind === 'rework' ? { brief: text } : {}) }) });
    if (!response.ok) throw new Error(await response.text());
  }
}
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Instruction received.' }], stopReason: 'stop' } }));
console.log(JSON.stringify({ type: 'agent_end', messages: [] }));
`, { mode: 0o755 });
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: dir },
    models: { default: { model: 'stub/model', reasoningEffort: 'low' } } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => model });
  channels = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  const bridge = new ChannelTicketBridge(dir, channels, error => { throw error; });
  service = new TicketRouterService(dir, readConfig, await fixedBudget(), runtime, bridge);
  onTestFinished(() => service.stop());
  rpc = new RpcRouter();
  registerChannelHandlers(rpc, channels, bridge);
  registerProjectHandlers(rpc, { workspaceRoot: dir });
  registerTicketHandlers(rpc, service, runtime, readConfig);
  cache = new QueryClient();
  onTestFinished(() => cache.clear());
  onTestFinished(async () => {
    if (root) await React.act(() => root!.unmount());
    root = undefined;
    document.body.replaceChildren();
    closeSidePanel();
  });
});

async function attentionCards(layout: 'regular' | 'compact' = 'regular') {
  const { decisions } = await api.channel.list({ includeDecisions: true });
  const { attention } = groupWork(await ticket.summaries({ attentionOnly: true }), decisions);
  const props = { api, generation, refresh: ticket.summaries };
  const cards = await Promise.all(attention.map(async item => {
    if ('decision' in item) return <ChannelReviewCard key={item.decision.messageId} decision={item.decision} {...props} available channelHref="/channel" />;
    const row = 'question' in item ? item.question : item.ticket;
    if (!isWorkDecision(row)) return null;
    const detail = await ticket.get({ key: row.key });
    return <TicketReviewCard key={detail.key} ticket={detail} {...props} inWorkbench />;
  }));
  return renderToStaticMarkup(<QueryClientProvider client={cache}><LayoutProvider value={layout}>{cards}</LayoutProvider></QueryClientProvider>);
}

async function reviewTicket(title: string, pending = false, project?: string, labels?: string[]) {
  const { key } = await ticket.create({ title, project, labels, status: 'todo', spec_tests: pending ? [
    { feature: 'Export', rule: 'format', example: 'CSV', kind: 'example', status: 'pending' },
  ] : [] });
  await ticket.transition({ key, to: 'in_progress' });
  return key;
}

describe('Work queue decisions', () => {
  it('keeps the technical history in the ticket and answers its channel question in the thread without changing the ticket', async () => {
    const key = await reviewTicket('Inspect export', false, 'exporter');
    await channels.reconcileProjectChannels(['exporter']);
    const channel = (await channels.getChannelByRootProject('exporter'))!;
    TicketBoard.run(dir, false, board => board.addSession(key, { sessionId: 'export-run', model: 'worker' }, 'local'));
    const { message } = await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', decisionId: 'export', ticketKey: key, prompt: 'Accept the export?',
        options: [{ id: 'yes', label: 'Accept' }] } });
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    function Work() {
      const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => ticket.list() });
      const panel = useSidePanelState();
      const rows = tickets.data ?? [];
      return <><WorkQueue work={groupWork(rows)} tickets={rows} generation={generation} api={api} />
        <aside>{panel.view === 'ticket' && !panel.channelPanel && renderPanelContent(panel, api)}</aside></>;
    }
    await React.act(() => root!.render(<QueryClientProvider client={cache}><Work /></QueryClientProvider>));
    const attention = () => container.querySelector<HTMLButtonElement>('ul[aria-label="需要关注"] li button');
    async function wait(check: () => void) {
      await vi.waitFor(async () => { await React.act(() => new Promise(resolve => setTimeout(resolve, 1))); check(); });
    }
    await wait(() => expect(attention()).not.toBeNull());
    await React.act(() => attention()!.click());
    const canvas = container.querySelector('aside')!;
    await wait(() => expect(canvas.querySelector('h3')?.textContent).toBe('Inspect export'));
    const review = canvas.querySelector('[aria-label="决策请求"]')!;
    expect(review.querySelector('details, a[title*="Transcript"]')).toBeNull();
    const accept = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Accept')!;
    await React.act(async () => {
      accept.click();
      await expect.poll(async () => (await ticket.get({ key })).decisionCard).toBeUndefined();
    });
    await wait(() => expect(attention()).toBeNull());
    expect(canvas.querySelector('h3')?.textContent).toBe('Inspect export');
    expect((await ticket.get({ key })).status).toBe('in_progress');
    expect((await api.channel.thread.list({ channelId: channel.id, threadRootId: message.id })).replies).toMatchObject([{ authorKind: 'user', text: '已决定：Accept' }]);
    expect(await attentionCards()).toBe('');
  });

  it('shows a held video cover only for the verified candidate', async () => {
    const { key } = await ticket.create({ title: 'Review playback', project: 'demo', status: 'todo' });
    // A failed dispatch retains the worktree identity while the ticket Bot reviews the failure.
    await rpc.invoke('router.tick', {});
    const { meta } = await ticket.get({ key });
    const state = new RouterStateStore(dir);
    const todo = state.readTodo(meta!.todo_id!);
    const candidate = 'a'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.requestWorkerRound(key, { id: 'playback-round', text: 'Review playback in the worktree.' }, 3);
      board.handoff(key, candidate);
    });
    const [row] = await ticket.list();
    const artifact = { kind: 'video' as const, sha256: 'b'.repeat(64), bytes: 2048, uri: `state://evidence/${key}/${todo.id}/clip.mp4` };
    state.writeTodo({ ...todo, verified_commit: 'c'.repeat(40), verified_evidence: [artifact] });
    const readTodo = (id: string) => request<WorkspaceResult<'ticket.runtime.get'>>('ticket.runtime.get', { id });
    expect(await ticketArtifacts(row, readTodo)).toEqual([]);
    const history = { ...artifact, kind: 'screenshot' as const, uri: `state://evidence/${key}/${todo.id}/git-log.png`, sha256: 'd'.repeat(64) };
    state.writeTodo({ ...todo, verified_commit: candidate, verified_evidence: [artifact, history] });
    cache.setQueryData(['workspace', generation, 'ticket-evidence', key, todo.id, candidate], (await readTodo(todo.id)).verified_evidence);
    expect(await attentionCards()).not.toContain('Review playback');
    TicketBoard.run(dir, false, board => board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
      whatChanged: 'Updated playback', whatVerified: 'Video recorded', decisionNeeded: true, reason: 'Confirm the playback quality',
    }, []));
    await channels.reconcileProjectChannels(['demo']);
    await service.channelBridge!.flush();
    // The review asks for a ruling, but the ticket waits for the user only once the channel Bot has posted the question.
    expect(await attentionCards()).not.toContain('Review playback');
    const channel = (await channels.getChannelByRootProject('demo'))!;
    const firstDecision = await api.channel.card.post({ channelId: channel.id,
      authorKind: 'bot', authorId: channel.ownerBotId, card: { kind: 'decision', ticketKey: key, decisionId: 'playback',
        prompt: 'Accept playback?', options: [{ id: 'approve', label: 'Approve' }, { id: 'wait', label: 'Wait' }] } });
    for (const html of [await attentionCards('regular'), await attentionCards('compact')]) {
      expect(html).toContain('<video');
      expect(html).toContain(`/api/evidence/${key}/${artifact.sha256}`);
      for (const text of ['Accept playback?', 'Approve', 'Wait']) expect(html).toContain(text);
      expect(html).not.toMatch(/Transcript|工作会话|技术细节|批准交付|打回返工/);
      expect(html).not.toContain(history.sha256);
      expect(html).not.toContain(artifact.uri);
    }
    cache.setQueryData(['workspace', generation, 'ticket-evidence', key, todo.id, candidate], []);
    const summaryOnly = await attentionCards();
    expect(summaryOnly).not.toMatch(/<video|<img/);
    expect(summaryOnly).toContain('Accept playback?');

    // Human To-Do evidence contract: the owner can attach the latest capture directly to the decision.
    await api.channel.card.action({ channelId: channel.id, messageId: firstDecision.message.id, action: 'resolve_decision', optionId: 'wait' });
    const capture = `data:image/png;base64,${(await renderTerminalPng(['Playback preview'])).toString('base64')}`;
    await api.channel.message.post({ channelId: channel.id,
      authorKind: 'bot', authorId: channel.ownerBotId, cards: [
        { kind: 'decision', ticketKey: key, decisionId: 'revision', prompt: 'Accept the revision?', options: [{ id: 'yes', label: 'Yes' }] },
        { kind: 'evidence', ticketKey: key, summary: 'Revised playback', artifacts: [{ uri: capture, mediaType: 'image' }, { uri: history.uri, mediaType: 'image' }] },
        { kind: 'evidence', ticketKey: 'OTHER-1', summary: 'Unrelated capture', artifacts: [{ uri: capture, mediaType: 'image' }] },
      ] });
    for (const prior of [[], [artifact, history]]) {
      cache.setQueryData(['workspace', generation, 'ticket-evidence', key, todo.id, candidate], prior);
      for (const layout of ['regular', 'compact'] as const) {
        const html = await attentionCards(layout);
        expect(html).toContain(`src="${capture}"`);
        expect(html).not.toMatch(/Unrelated capture|<video|git-log\.png/);
        expect(html).not.toContain(history.sha256);
        expect(html).toContain('Accept the revision?');
      }
    }
  });

  // Source: Decision-first ticket and inbox spec, section 4.3 (ST-4).
  it.each([['批准交付', 'approve', 'done'], ['打回返工', 'rework', 'todo']] as const)(
    'sends %s through ticket.instruct and omits manual lifecycle controls', async (label, kind, status) => {
      const key = await reviewTicket('Check file format');
      const row = await ticket.get({ key });
      const invoke = vi.fn((method, params) => request(method, params ?? {}));
      const bridge = createWorkspaceBridge((method, params) => invoke(method, params) as Promise<WorkspaceResult<typeof method>>);
      vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
      const container = document.body.appendChild(document.createElement('div'));
      root = createRoot(container);
      await React.act(() => root!.render(<QueryClientProvider client={cache}>
        <TicketReviewCard ticket={row} api={bridge} generation={generation} refresh={ticket.list} />
      </QueryClientProvider>));
      const legacyActions = /批准 → Todo|通过 → Done|FF-Merge|清理 Worktree|>Push<|确认流转|流转状态/;
      expect(container.querySelector('select')).toBeNull();
      expect(container.innerHTML).not.toMatch(legacyActions);
      cache.setQueryData(['workspace', generation, 'ticket', key], row);
      const detail = renderToStaticMarkup(<QueryClientProvider client={cache}><LayoutProvider value="regular">
        {renderPanelContent({ view: 'ticket', generation, ticketKey: key }, bridge, null)}
      </LayoutProvider></QueryClientProvider>);
      expect(detail).toContain('批准交付');
      expect(detail).not.toMatch(legacyActions);
      const button = Array.from(container.querySelectorAll('button')).find(button => button.textContent === label)!;
      await React.act(async () => { button.click(); });
      await expect.poll(() => ticket.get({ key })).toMatchObject({ status });
      expect(invoke.mock.calls.filter(([method]) => method.startsWith('ticket.') && !['ticket.runtime.get'].includes(method)))
        .toEqual([['ticket.instruct', { key, kind }]]);
    });
});
