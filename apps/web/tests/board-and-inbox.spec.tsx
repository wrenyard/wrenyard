// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: Desktop V2 Spec 05, Jira board and review inbox.
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { Storage } from 'happy-dom';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite';
import {
    ChannelStore,
    ChannelTicketBridge,
    PiRuntimeService, RpcRouter,
    TicketBoard,
    TicketRouterService,
    fixedBudget,
    getWrenyardEventBus,
    normalizeWrenyardServiceConfig,
    registerChannelHandlers,
    registerProjectHandlers,
    registerTicketHandlers,
    renderTerminalPng,
    resolveWebEvidence,
    reviewIntentHash
} from '../../../tests/spec/_web-daemon';
import { ticketArtifacts, ticketPreviewUrl } from '../src/ticket-evidence';
import { evidencePath } from '@wrenyard/paths/evidence';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { useWorkspace } from '../src/renderer/app/useWorkspace';
import { IconRail } from '../src/renderer/app/IconRail';
import { workspaceChannelsKey } from '../src/renderer/lib/channel-read';
import { installTicketRefresh, ticketSummaryKey } from '../src/renderer/lib/ticket-queries';
import { routeWorkspaceEvent } from '../src/renderer/lib/web-bridge';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { ChannelReviewCard, TicketReviewCard } from '../src/renderer/pages/tickets/TicketReviewCard';
import { galleryItem } from '../src/renderer/pages/tickets/EvidenceGallery';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { activePiSessionCount, groupWork, hasInboxDecision, isWorkDecision, needsReview, sessionSummary } from '../src/renderer/pages/board/model';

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

/** A review without a question needs a person only once its project Bot has been idle for longer than the grace period. */
const afterGrace = () => Date.now() + 61_000;

async function attentionCards(layout: 'regular' | 'compact' = 'regular', now = Date.now()) {
  const { decisions } = await api.channel.list({ includeDecisions: true });
  const { attention } = groupWork(await ticket.summaries({ attentionOnly: true }), decisions, undefined, undefined, now);
  const props = { api, generation, refresh: ticket.summaries };
  const cards = await Promise.all(attention.map(async item => {
    if ('decision' in item) return <ChannelReviewCard key={item.decision.messageId} decision={item.decision} {...props} available channelHref="/channel" />;
    const row = 'question' in item ? item.question : item.ticket;
    const detail = await ticket.get({ key: row.key });
    if (!isWorkDecision(row) && !('stalled' in item) && !(row.status === 'blocked' && detail.needsHumanDecision)) return null;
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

async function renderList(tickets: WorkspaceResult<'ticket.list'>, layout: 'regular' | 'compact' = 'regular') {
  await React.act(() => root!.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}>
    <WorkQueue work={groupWork(tickets)} tickets={tickets} generation={generation} api={api} />
  </LayoutProvider></QueryClientProvider>));
}

async function mountList(tickets: WorkspaceResult<'ticket.list'>, layout?: 'regular' | 'compact') {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await renderList(tickets, layout);
  return container;
}

function selectValue(field: HTMLSelectElement, value: string) {
  return React.act(() => {
    field.value = value;
    field.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

defineSpecSuite({ name: 'Active workers on tickets', requireItemIds: true, features: [feature('Ticket board and list', [
  rule('WKC_1', 'Show the number of running worker sessions on each ticket', [
    example('WKC_1a', 'Count every running external Pi session: router-worker, worker and reviewer'),
    example('WKC_1b', 'Queue rows distinguish active workers from automation without a live stage'),
  ]),
])] }, {
  verify_WKC_1a() {
    expect(activePiSessionCount({})).toBe(0);
    expect(activePiSessionCount({ sessions: [] })).toBe(0);
    // Unified external Pi sessions §3: a running read-only reviewer counts like a running coding Worker.
    for (const kind of ['router-worker', 'worker', 'reviewer', 'manual', 'bot']) {
      for (const status of ['running', 'completed', 'failed', 'interrupted']) {
        const expected = status === 'running' && ['router-worker', 'worker', 'reviewer'].includes(kind) ? 1 : 0;
        expect(activePiSessionCount({ sessions: [{ kind, status }] }), `${kind} ${status}`).toBe(expected);
      }
    }
    expect(activePiSessionCount({ sessions: [{ kind: 'router-worker', status: 'running' }, { kind: 'reviewer', status: 'running' }, { kind: 'worker', status: 'completed' }] })).toBe(2);
  },
  async verify_WKC_1b() {
    const active = await ticket.create({ title: 'Parallel work', project: 'demo', status: 'todo' });
    const idle = await ticket.create({ title: 'Manual session only', status: 'todo' });
    TicketBoard.run(dir, false, board => {
      board.claim(active.key, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'wrenyard/fixture' });
      board.move(idle.key, 'in_progress', 'local');
      for (const { key } of [active, idle]) {
        board.addSession(key, { sessionId: 'manual', kind: 'manual', model: 'reviewer' }, 'local');
      }
      for (const kind of ['router-worker', 'worker'] as const) {
        board.addSession(active.key, { sessionId: kind, kind, model: 'worker' }, 'router');
      }
    });
    const page = await mountList(await ticket.list());
    function checkRows(activeLabel: string) {
      const rows = Array.from(page.querySelectorAll('ul[aria-label="工作中"] > li'));
      expect(rows).toHaveLength(2);
      for (const row of [active, idle]) {
        const element = rows.find(el => el.textContent?.includes(row.key))!;
        expect(element.querySelector('[data-working-agents]')).toBeNull();
        expect(element.querySelectorAll('[role="img"]')).toHaveLength(1);
        expect(element.querySelector('[role="img"]')?.getAttribute('aria-label')).toBe(row.key === active.key ? activeLabel : '工作中');
        expect(element.textContent).not.toMatch(/运行中|占用运行槽/);
      }
    }
    checkRows('正在编码');
    TicketBoard.run(dir, false, board => board.updateSession(active.key, { sessionId: 'router-worker', status: 'completed' }, 'router'));
    await renderList(await ticket.list());
    checkRows('正在编码');
    TicketBoard.run(dir, false, board => board.updateSession(active.key, { sessionId: 'worker', status: 'failed' }, 'router'));
    await renderList(await ticket.list());
    checkRows('工作中');
  },
});

describe('Ticket property Session line', () => {
  // Source: unified durable session view spec, section 2.2.
  it('counts every Session once and names only the running and failed ones', () => {
    expect(sessionSummary([])).toBeUndefined();
    expect(sessionSummary([{ kind: 'router-worker', status: 'completed' }, { kind: 'reviewer', status: 'completed' }])).toBe('2 个 Session');
    expect(sessionSummary([{ kind: 'router-worker', status: 'running' }, { kind: 'worker', status: 'failed' }, { kind: 'manual', status: 'running' },
      { kind: 'reviewer', status: 'interrupted' }])).toBe('4 个 Session · 1 运行中 · 1 失败');
  });
});

describe('Ticket evidence', () => {
  it('resolves the latest delivered screenshot and confines reads to its ticket', async () => {
    const key = await reviewTicket('Review exported image');
    const folder = join(dir, 'evidence', key);
    await mkdir(folder, { recursive: true });
    const first = join(folder, 'first.png'), last = join(folder, 'last.png');
    const bytes = await renderTerminalPng(['Export completed']);
    await writeFile(first, await renderTerminalPng(['First draft']));
    await writeFile(last, bytes);
    const { meta } = await ticket.deliver({ key, evidence: [first, last] });
    const artifact = (await ticketArtifacts(await ticket.get({ key }), id => api.ticket.runtime.get({ id }))).at(-1)!;
    expect(artifact.sha256).toBe(meta!.acceptance_evidence[1].sha256);
    const src = ticketPreviewUrl(key, artifact);
    const preview = await resolveWebEvidence(src, () => dir);
    expect(preview?.mime).toBe('image/png');
    expect(await readFile(preview!.path)).toEqual(bytes);
    expect(await resolveWebEvidence(src, () => '')).toBeNull();
    expect(preview?.isCurrent()).toBe(true);
    await ticket.reopen({ key });
    expect(await resolveWebEvidence(src, () => dir)).toBeNull();
    await symlink(first, join(folder, 'alias.png'));
    for (const uri of [`state://evidence/${key}/../first.png`, `state://evidence/${key}/alias.png`, 'file:///first.png']) {
      expect(await evidencePath(dir, key, uri)).toBeNull();
    }
  });
});

describe('Work queue decisions', () => {
  defineSpecSuite({ name: 'Owner decision inbox', requireItemIds: true, features: [feature('Human decisions', [
    rule('ESC_1', 'Surface actionable owner decisions', [example('ESC_1e', 'Show an active escalation until the Owner decision is answered')]),
  ])] }, { verify_ESC_1e });

  async function verify_ESC_1e() {
    await ticket.create({ title: 'Generate the export' });
    const { key } = await ticket.create({ title: 'Choose a format', project: 'formats/export', status: 'todo' });
    await channels.reconcileProjectChannels(['formats/export']);
    const channel = (await channels.getChannelByRootProject('formats'))!;
    await ticket.transition({ key, to: 'in_progress' });
    TicketBoard.run(dir, false, board => board.escalate(key, { reason: 'format', summary: 'Waiting for format selection' }));
    await service.channelBridge!.flush();
    expect(await attentionCards()).toContain('项目 Bot 正在处理');
    expect(await attentionCards()).toContain('在频道中查看');
    const { message } = await api.channel.card.post({ channelId: channel.id,
      authorKind: 'bot', authorId: channel.ownerBotId, card: { kind: 'decision', decisionId: 'format', ticketKey: key,
        prompt: 'Select the export format', summary: 'CSV opens in spreadsheets, while JSON preserves nested fields.',
        options: [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }] } });
    // Self-contained minimal decision card spec §3.1–4.
    const html = await attentionCards('compact');
    expect(html).not.toMatch(/Generate the export|Choose a format|尚无自动验收记录|Waiting for format selection|<dl|<table|line-clamp/);
    for (const text of ['Select the export format', 'CSV opens in spreadsheets, while JSON preserves nested fields.', 'CSV', 'JSON', '回复项目 Bot…']) expect(html).toContain(text);
    await api.channel.card.action({ channelId: channel.id, messageId: message.id, optionId: 'csv', action: 'resolve_decision' });
    expect(await attentionCards()).not.toContain('Choose a format');
    expect((await ticket.get({ key })).status).toBe('blocked');
    expect(groupWork(await ticket.list()).attention.map(item => 'ticket' in item && item.ticket.key)).toEqual([key]);
    expect(await attentionCards()).toBe('');
    const reloaded = new ChannelTicketBridge(dir, new ChannelStore({ workspaceRoot: dir, stateRoot: dir }), error => { throw error; });
    const stored = TicketBoard.run(dir, true, board => board.view(key));
    expect(needsReview(await reloaded.withDecision(stored))).toBe(false);
    await ticket.reopen({ key });
    await ticket.transition({ key, to: 'in_progress' });
    TicketBoard.run(dir, false, board => board.escalate(key, { reason: 'format', summary: 'Confirm the revised format' }));
    await service.channelBridge!.flush();
    expect(await attentionCards()).toContain('项目 Bot 正在处理');
    expect(await attentionCards()).not.toContain('Confirm the revised format');
    expect(await attentionCards()).not.toContain('Select the export format');
  }

  // Source: Decision-first inbox spec §5.1 and the automated-review badge regression (ST-1).
  it('adds a managed ticket in review to the badge and queue only when a human decision is needed', async () => {
    const { key } = await ticket.create({ title: 'Review the export', project: 'demo' });
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    const candidate = 'c'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'wrenyard/fixture' });
      board.handoff(key, candidate);
    });

    function Queue() {
      const workspace = useWorkspace(false);
      return <>
        <IconRail page="work" workspace={workspace} unreadChannels={0} onSelect={() => {}} onSettings={() => {}} activity={null} />
        <WorkQueue work={workspace.work} tickets={workspace.tickets.data ?? []} generation={workspace.generation} />
      </>;
    }

    async function checkAttention(count: number, content: string) {
      // Feed the actual daemon snapshots to the workspace queries without browser polling.
      const summaries = await ticket.summaries();
      cache.setQueryData(ticketSummaryKey(0), summaries);
      cache.setQueryData(workspaceChannelsKey(0), await api.channel.list({ includeDecisions: true }));
      const view = document.createElement('div');
      view.innerHTML = renderToStaticMarkup(<QueryClientProvider client={cache}><Queue /></QueryClientProvider>);
      const work = view.querySelector('button[aria-label="工作"]');
      const unfinished = (await ticket.summaries()).filter(row => !['done', 'cancelled'].includes(row.status) && !['epic', 'story'].includes(row.type)).length;
      // The badge counts every unfinished execution task and names the ones that need attention.
      expect(work?.getAttribute('aria-description')).toBe(unfinished ? `${unfinished} 项未完成${count ? `，含 ${count} 项需关注` : ''}` : null);
      const badge = work?.querySelector('[data-entry-badge="work"]');
      expect(Boolean(badge)).toBe(unfinished > 0);
      expect(badge?.textContent).toBe(unfinished > 0 ? String(unfinished) : undefined);
      expect(Boolean(badge?.classList.contains('bg-warning'))).toBe(count > 0);
      const rows = view.querySelectorAll('ul[aria-label="需要关注"] > li');
      expect(rows).toHaveLength(count);
      if (content) {
        expect(rows[0].textContent).toContain('Review the export');
        expect((await attentionCards())).toContain(content);
      }
    }

    expect(await ticket.get({ key })).toMatchObject({ status: 'in_progress', meta: { todo_id: '0123abcd' } });
    await reviewTicket('Review without a recorded request', false, 'demo');
    await checkAttention(0, '');
    const { message } = await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', decisionId: 'format', ticketKey: key, prompt: 'Which export format?', options: [{ id: 'csv', label: 'CSV' }, { id: 'wait', label: 'Wait' }] } });
    await checkAttention(1, 'Which export format?');
    await api.channel.card.action({ channelId: channel.id, messageId: message.id, optionId: 'csv', action: 'resolve_decision' });
    await checkAttention(0, '');

    TicketBoard.run(dir, false, board => board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
      whatChanged: 'Updated the export', whatVerified: 'Gates finished', decisionNeeded: false, reason: 'Ready to deliver',
    }, []));
    await checkAttention(0, '');
    const verdict = { whatChanged: 'Updated the export', whatVerified: 'Gates finished', decisionNeeded: true, reason: 'Confirm the export layout' };
    const { message: handoff } = await api.channel.message.post({ channelId: channel.id, authorKind: 'bot', authorId: `ticket-bot:${key}`,
      text: 'Please review the export layout in the project channel.' });
    TicketBoard.run(dir, false, board => board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
      ...verdict, channelMessageId: handoff.id,
    }, []));
    await checkAttention(0, '');
    const { message: ownerDecision } = await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', decisionId: 'layout', ticketKey: key, prompt: 'Approve the layout?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] } });
    expect((await ticket.get({ key })).decisionCard).toMatchObject({ messageId: ownerDecision.id, threadRootId: ownerDecision.id });
    await checkAttention(1, 'Approve the layout?');
    await api.channel.card.action({ channelId: channel.id, messageId: ownerDecision.id, optionId: 'yes', action: 'resolve_decision' });
    await checkAttention(0, '');
    TicketBoard.run(dir, false, board => board.recordReview(key, candidate, reviewIntentHash(board.view(key)), verdict, []));
    await checkAttention(0, '');
    expect(await attentionCards('regular', afterGrace())).toContain('项目 Bot 正在处理');
    TicketBoard.run(dir, false, board => board.instruct(key, { kind: 'approve' }, 'local'));
    await checkAttention(0, '');
  });

  // Source: Local delivery inbox acceptance criteria.
  it('keeps pending review gates out until the Owner asks about them', async () => {
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    const key = await reviewTicket('Check export', true, 'demo', ['review:screenshot']);
    expect((await ticket.get({ key })).needsHumanDecision).toBeFalsy();
    expect(await attentionCards()).toBe('');
    await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', decisionId: 'accept', ticketKey: key, prompt: 'Accept export?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] } });
    expect(await attentionCards()).toContain('Accept export?');
  });

  // Source: Branch delivery spec A2, BDC_2a.
  it('leaves the default delivery target to the project even without a local checkout', async () => {
    for (const [name, branch, auto_push] of [['demo', 'release/stable', true], ['preview', 'trunk', false]] as const) {
      const directory = join(dir, 'projects', name);
      await mkdir(directory, { recursive: true });
      const host = name === 'demo' ? `${hostname()}.unmapped.invalid` : hostname();
      await writeFile(join(directory, `${name}.fmproj`), JSON.stringify({ name, description: 'Test project', hosts: { [host]: dir },
        git: { default_branch: branch, auto_push } }));
    }
    expect(await request('project.catalog', {})).toEqual([{ name: 'preview' }]);
    const invoke = vi.spyOn(rpc, 'invoke');
    await mountList([]);
    await React.act(() => document.querySelector<HTMLButtonElement>('button[aria-label="新建单据"]')!.click());
    const dialog = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const type = dialog.querySelector<HTMLSelectElement>('select[aria-label="类型"]')!;
    const project = dialog.querySelector<HTMLInputElement>('input[name="project"]')!;
    const setProject = (value: string) => React.act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(project, value);
      project.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(type.value).toBe('task');
    await setProject('preview');
    await selectValue(type, 'bug');
    expect(dialog.textContent).not.toMatch(/交付到|自动推送|origin\//);
    const submit = dialog.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    const words = dialog.querySelector<HTMLTextAreaElement>('textarea[name="human_input"]')!;
    await React.act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(words, 'Verify a branch delivery');
      words.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await setProject('unknown');
    await React.act(async () => { submit.click(); });
    await vi.waitFor(async () => {
      await React.act(() => new Promise<void>(done => setTimeout(done, 1)));
      expect(dialog.querySelector('[role="alert"]')?.textContent).toContain('Unknown project');
    });
    expect(await ticket.list()).toEqual([]);
    expect(invoke.mock.calls.find(([method]) => method === 'ticket.create')?.[1]).not.toHaveProperty('deliver_to');
    await setProject('demo');
    expect(words.value).toBe('Verify a branch delivery');
    await React.act(async () => { submit.click(); });
    await vi.waitFor(async () => {
      await React.act(() => new Promise<void>(done => setTimeout(done, 1)));
      expect(getSidePanelState().view).toBe('ticket');
    });
    expect(invoke.mock.calls).toContainEqual(['ticket.create', {
      type: 'bug', project: 'demo', human_input: 'Verify a branch delivery',
    }]);
    const panel = getSidePanelState();
    if (panel.view !== 'ticket') throw new Error('Expected the created ticket panel');
    expect(await ticket.get({ key: panel.ticketKey })).toMatchObject({ type: 'bug', project: 'demo',
      delivery_target: { branch: 'release/stable', push: false, isDefault: true } });
    expect(await ticket.list()).toEqual([]);
  });

  // Source: Decision-first inbox spec §5.1 and the explicit human decision requirement.
  it('shows only the active Owner decision on an unmanaged review for each delivery target', async () => {
    const key = await reviewTicket('Select a delivery target', false, 'demo');
    expect((await ticket.get({ key })).delivery_target).toEqual({ branch: 'main', push: false, isDefault: true });
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    expect((await ticket.get({ key })).meta?.todo_id).toBeFalsy();
    expect(await attentionCards()).toBe('');
    const { message } = await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', ticketKey: key, decisionId: 'target', prompt: 'Choose delivery target?', options: [{ id: 'yes', label: 'Confirm' }, { id: 'no', label: 'Wait' }] } });
    expect((await ticket.get({ key })).decisionCard?.messageId).toBe(message.id);
    expect(await attentionCards()).toContain('Choose delivery target?');
    for (const deliver_to of ['main', null]) {
      await ticket.update({ key, deliver_to });
      expect((await ticket.list()).filter(hasInboxDecision).map(row => row.key)).toEqual([key]);
      expect(await attentionCards()).toContain('Choose delivery target?');
    }
    await api.channel.card.action({ channelId: channel.id, messageId: message.id, optionId: 'yes', action: 'resolve_decision' });
    expect(await attentionCards()).toBe('');
  });

  // Decision-first inbox spec §5.1: labels alone cannot request a review.
  it('keeps a visual review out of the inbox while the ticket is running', async () => {
    const { key } = await ticket.create({ title: 'Inspect the export screenshot', project: 'demo', labels: ['review:screenshot'] });
    await ticket.transition({ key, to: 'in_progress' });
    expect((await ticket.get({ key })).needsHumanDecision).toBeFalsy();
    expect(await attentionCards()).toBe('');
  });

  // Decision-first inbox spec §5.2: a pending channel decision takes the place of the default review card until it is resolved.
  it('keeps a managed local review in the inbox until the ticket is dealt with', async () => {
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    const managed = await ticket.create({ title: 'Review the local delivery', project: 'demo' });
    const candidate = 'c'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(managed.key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'wrenyard/fixture' });
      board.handoff(managed.key, candidate);
      board.recordReview(managed.key, candidate, reviewIntentHash(board.view(managed.key)), {
        whatChanged: 'Updated delivery', whatVerified: 'Gates finished', decisionNeeded: false, reason: 'Ready to deliver',
      }, []);
    });
    expect(await attentionCards()).toBe('');
    TicketBoard.run(dir, false, board => {
      board.recordReview(managed.key, candidate, reviewIntentHash(board.view(managed.key)), {
        whatChanged: 'Updated delivery', whatVerified: 'Gates finished', decisionNeeded: true, reason: 'Verify the output',
      }, []);
    });
    expect((await ticket.list()).filter(needsReview).map(row => row.key)).toEqual([managed.key]);
    expect(await attentionCards()).toBe('');
    expect(await attentionCards('regular', afterGrace())).toContain('项目 Bot 正在处理');
    await service.channelBridge!.flush();
    const { message } = await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', decisionId: 'local', ticketKey: managed.key, prompt: 'Approve the local delivery?', options: [{ id: 'yes', label: 'Confirm' }, { id: 'no', label: 'Wait' }] } });
    expect((await ticket.get({ key: managed.key })).decisionCard?.messageId).toBe(message.id);
    const pending = await attentionCards();
    for (const text of ['Approve the local delivery?', 'Confirm']) expect(pending).toContain(text);
    expect(pending).not.toMatch(/批准交付|打回返工/);
    await api.channel.card.action({ channelId: channel.id, messageId: message.id, optionId: 'yes', action: 'resolve_decision' });
    expect((await ticket.get({ key: managed.key })).decisionCard).toBeUndefined();
    expect(await attentionCards()).toBe('');
    expect(await attentionCards()).not.toContain('稍后');
    expect((await ticket.get({ key: managed.key })).status).toBe('in_progress');
  });

  it('shows the live options of the channel decision under the ticket title and resolves that decision', async () => {
    const { key } = await ticket.create({ title: 'Review the export', project: 'demo' });
    const candidate = 'd'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'wrenyard/fixture' });
      board.handoff(key, candidate);
      board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
        whatChanged: 'Updated the export', whatVerified: 'Gates finished', decisionNeeded: true, reason: 'Confirm the export layout',
      }, []);
    });
    await channels.reconcileProjectChannels(['demo']);
    await service.channelBridge!.flush();
    const channel = (await channels.getChannelByRootProject('demo'))!;
    // Daemon events reach the open ticket the way the event stream delivers them.
    onTestFinished(installTicketRefresh(cache, () => true));
    onTestFinished(getWrenyardEventBus().subscribe({ handle: ({ kind, data, source }) => routeWorkspaceEvent(kind, data, source) }));
    const invoke = vi.fn(request);
    const bridge = createWorkspaceBridge((method, params) => invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const container = document.body.appendChild(document.createElement('div'));
    root = createRoot(container);
    await React.act(() => root!.render(<QueryClientProvider client={cache}><LayoutProvider value="regular">
      {renderPanelContent({ view: 'ticket', generation, ticketKey: key }, bridge, null)}
    </LayoutProvider></QueryClientProvider>));
    const review = () => container.querySelector('[aria-label="决策请求"], [aria-label="单据决策"]');
    const choices = () => Array.from(review()?.querySelectorAll<HTMLButtonElement>('button:not([type="submit"])') ?? [])
      .filter(button => !button.closest('form'));
    const shows = (...labels: string[]) => React.act(() => vi.waitFor(() => expect(choices().map(button => button.textContent)).toEqual(labels)));
    await shows();

    const post = (decisionId: string, prompt: string, summary: string, options: { id: string; label: string }[]) =>
      api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
        card: { kind: 'decision', decisionId, ticketKey: key, prompt, summary, options } });
    const { message } = await post('format', 'Which export format ships?', 'Both formats passed the gates.', [
      { id: 'csv', label: 'Ship CSV' }, { id: 'later', label: 'Decide later' }]);
    await shows('Ship CSV', 'Decide later');
    expect(review()!.querySelector('h3')?.textContent).toBe('Which export format ships?');
    expect(review()!.textContent).toContain('Both formats passed the gates.');
    expect(review()!.textContent).not.toMatch(/批准交付|打回返工|Confirm the export layout/);

    await React.act(async () => choices()[1].click());
    await shows();
    expect(invoke).toHaveBeenCalledWith('channel.card.action',
      { channelId: channel.id, messageId: message.id, cardIndex: 0, action: 'resolve_decision', optionId: 'later' });
    expect(invoke.mock.calls.map(([method]) => method)).not.toContain('ticket.instruct');
    expect(await channels.getCard(channel.id, message.id, 0)).toMatchObject({ resolvedOptionId: 'later' });

    // A decision answered in the channel leaves the open ticket as well.
    const next = await post('header', 'Keep the header row?', 'Readers asked for it.', [{ id: 'keep', label: 'Keep it' }, { id: 'skip', label: 'Skip it' }]);
    await shows('Keep it', 'Skip it');
    await api.channel.card.action({ channelId: channel.id, messageId: next.message.id, action: 'resolve_decision', optionId: 'keep' });
    await shows();
  });

  // Source: Local delivery inbox acceptance criteria.
  it('shows a stored review verdict without escalation metadata', async () => {
    const { key } = await ticket.create({ title: 'Review the restored verdict', project: 'demo' });
    const candidate = 'b'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'wrenyard/fixture' });
      board.handoff(key, candidate);
      board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
        whatChanged: 'Updated the export', whatVerified: 'Gates finished', decisionNeeded: true, reason: 'Verify the restored export',
      }, []);
    });
    const path = join(dir, 'tickets', `${key}.json`);
    const stored = JSON.parse(await readFile(path, 'utf8'));
    delete stored.meta.escalation;
    await writeFile(path, JSON.stringify(stored));
    expect((await ticket.get({ key })).needsHumanDecision).toBe(true);
    expect(await attentionCards('regular', afterGrace())).toContain('Verify the restored export');
    const { instruction } = TicketBoard.run(dir, false, board => board.instruct(key, { kind: 'approve' }, 'local'));
    expect(instruction).toMatchObject({ kind: 'approve', candidate_commit: candidate });
  });

  it('closes a settled channel question after its escalation metadata is removed', async () => {
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    const { key } = await ticket.create({ title: 'Review without escalation state', project: 'demo', status: 'todo' });
    const candidate = 'f'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'wrenyard/fixture' });
      board.handoff(key, candidate);
      board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
        whatChanged: 'Updated the export', whatVerified: 'Gates passed', decisionNeeded: true, reason: 'Choose a format',
      }, []);
    });
    const first = await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', ticketKey: key, decisionId: 'format', prompt: 'Choose a format?', options: [{ id: 'csv', label: 'CSV' }] } });
    const path = join(dir, 'tickets', `${key}.json`);
    const stored = JSON.parse(await readFile(path, 'utf8'));
    delete stored.meta.escalation;
    await writeFile(path, JSON.stringify(stored));
    await api.channel.card.action({ channelId: channel.id, messageId: first.message.id, action: 'resolve_decision', optionId: 'csv' });
    expect((await ticket.get({ key })).needsHumanDecision).toBe(false);
    expect(await attentionCards()).toBe('');
    await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', ticketKey: key, decisionId: 'format-follow-up', prompt: 'Choose a follow-up format?', options: [{ id: 'json', label: 'JSON' }] } });
    expect(await attentionCards()).toContain('Choose a follow-up format?');
  });

  it.each(['answered', 'superseded'] as const)('keeps a question closed once %s when reviews are reconciled without escalation metadata', async outcome => {
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    const { key } = await ticket.create({ title: 'Review a settled question', project: 'demo', status: 'todo' });
    const candidate = 'd'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'fixture/review' });
      board.handoff(key, candidate);
      board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
        whatChanged: 'Updated the export', whatVerified: 'Gates passed', decisionNeeded: true, reason: 'Choose a format',
      }, []);
    });
    await service.channelBridge!.flush();
    const ask = (decisionId: string, prompt: string) => api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', ticketKey: key, decisionId, prompt, options: [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }] } });
    const { message } = await ask('format', 'Choose a format?');
    if (outcome === 'answered') await api.channel.card.action({ channelId: channel.id, messageId: message.id, action: 'resolve_decision', optionId: 'csv' });
    else await api.channel.thread.reply({ channelId: channel.id, threadRootId: message.id, authorKind: 'user', authorId: 'user', text: 'Use CSV.' });
    const path = join(dir, 'tickets', `${key}.json`);
    const stored = JSON.parse(await readFile(path, 'utf8'));
    delete stored.meta.escalation;
    await writeFile(path, JSON.stringify(stored));
    const feed = async () => (await api.channel.message.list({ channelId: channel.id })).messages.map(item => item.id);
    const before = await feed();

    await service.channelBridge!.reconcileReviews();
    const detail = await ticket.get({ key });
    expect(detail.needsHumanDecision).toBe(false);
    expect(detail.meta?.escalation).toBeUndefined();
    expect(await feed()).toEqual(before);
    expect(await attentionCards()).toBe('');

    await ask('format-follow-up', 'Choose a follow-up format?');
    await service.channelBridge!.reconcileReviews();
    expect(await attentionCards()).toContain('Choose a follow-up format?');
  });

  it('keeps a never-asked project review visible when escalation metadata is absent', async () => {
    await channels.reconcileProjectChannels(['demo']);
    const { key } = await ticket.create({ title: 'Review a never-asked delivery', project: 'demo', status: 'todo' });
    const candidate = 'a'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'fixture/review' });
      board.handoff(key, candidate);
      board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
        whatChanged: 'Updated the delivery', whatVerified: 'Gates passed', decisionNeeded: true, reason: 'Choose a format',
      }, []);
    });
    const path = join(dir, 'tickets', `${key}.json`);
    const stored = JSON.parse(await readFile(path, 'utf8'));
    delete stored.meta.escalation;
    await writeFile(path, JSON.stringify(stored));

    async function expectWaiting() {
      expect((await ticket.get({ key })).needsHumanDecision).toBe(true);
      const html = await attentionCards('regular', afterGrace());
      expect(html).toContain('项目 Bot 正在处理');
      expect(html).toContain('在频道中查看');
      expect(html).not.toMatch(/批准交付|打回返工/);
    }
    await expectWaiting();
    await service.channelBridge!.reconcileReviews();
    await expectWaiting();
  });

  // Decision-first inbox spec §5.1: a verified human review is independent of the delivery target and channel card.
  it('counts a review only after the gates finish', async () => {
    const managed = await ticket.create({ title: 'Review the verified delivery', project: 'demo',
      spec_tests: [{ feature: 'Export', rule: 'format', example: 'CSV', kind: 'example', status: 'pending' }], labels: ['review:required'] });
    const candidate = 'c'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(managed.key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'wrenyard/fixture' });
      board.handoff(managed.key, candidate);
    });
    expect((await ticket.list()).filter(needsReview)).toHaveLength(0);
    const verdict = { whatChanged: 'Updated delivery', whatVerified: 'Gates finished', decisionNeeded: true, reason: 'Verify the output' };
    // No verdict is recorded before the gates pass; the ticket stays in progress until a human decision is needed.
    const record = () => TicketBoard.run(dir, false, board => board.recordReview(managed.key, candidate, reviewIntentHash(board.view(managed.key)), verdict, []));
    expect(record).toThrow('Complete the spec tests before recording a review');
    expect((await ticket.get({ key: managed.key })).status).toBe('in_progress');
    TicketBoard.run(dir, false, board => {
      const [{ id }] = board.view(managed.key).spec_tests;
      board.recordSpecResults(managed.key, [{ id, status: 'passed' }]);
    });
    record();
    expect((await ticket.list()).filter(needsReview).map(row => row.key)).toEqual([managed.key]);
    expect(await attentionCards('regular', afterGrace())).toContain('Verify the output');
  });

  it('applies ticket eligibility to owner decisions about an escalation in the main feed', async () => {
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    const { key } = await ticket.create({ title: 'Review export layout', project: 'demo', status: 'todo' });
    await ticket.transition({ key, to: 'in_progress' });
    TicketBoard.run(dir, false, board => board.escalate(key, { reason: 'layout', summary: 'Layout needs review' }));
    await service.channelBridge!.flush();
    await api.channel.card.post({ channelId: channel.id,
      authorKind: 'bot', authorId: channel.ownerBotId, card: { kind: 'decision', ticketKey: key, decisionId: 'layout',
        prompt: 'Use this layout?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }] } });
    expect((await api.channel.list({ includeDecisions: true })).decisions).toEqual([]);
    expect(await attentionCards()).toContain('Layout needs review');
    await ticket.update({ key, deliver_to: 'main' });
    expect(await attentionCards()).toContain('Layout needs review');
  });

  it('closes a settled question when review summary and escalation reasons differ', async () => {
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    const { key } = await ticket.create({ title: 'Review a nonstandard escalation', project: 'demo', status: 'todo' });
    const candidate = 'e'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'fixture/review' });
      board.handoff(key, candidate);
      board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
        whatChanged: 'Updated the layout', whatVerified: 'Layout gates passed', decisionNeeded: true, reason: 'Choose the layout',
      }, []);
    });
    const stored = JSON.parse(await readFile(join(dir, 'tickets', `${key}.json`), 'utf8'));
    stored.meta.escalation.reason = 'layout';
    await writeFile(join(dir, 'tickets', `${key}.json`), JSON.stringify(stored));
    const first = await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', ticketKey: key, decisionId: 'layout', prompt: 'Use the revised layout?', options: [{ id: 'yes', label: 'Use it' }, { id: 'no', label: 'Keep the old one' }] } });
    expect(await attentionCards()).toContain('Use the revised layout?');
    await api.channel.card.action({ channelId: channel.id, messageId: first.message.id, optionId: 'yes', action: 'resolve_decision' });
    expect(await attentionCards()).toBe('');
    expect((await ticket.get({ key })).needsHumanDecision).toBe(false);
    const second = await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', ticketKey: key, decisionId: 'layout-follow-up', prompt: 'Choose the follow-up layout?', options: [{ id: 'new', label: 'New layout' }] } });
    expect(await attentionCards()).toContain('Choose the follow-up layout?');
    await api.channel.card.action({ channelId: channel.id, messageId: second.message.id, optionId: 'new', action: 'resolve_decision' });
    expect(await attentionCards()).toBe('');
  });

  // Source: Channel ask_question and tiered Bot authority spec, section 3.3.
  it('keeps an unanswered question in the inbox at every stage until its ticket is closed', async () => {
    const { key } = await ticket.create({ title: 'Plan export', project: 'demo' });
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    await api.channel.card.post({ channelId: channel.id, authorKind: 'bot', authorId: channel.ownerBotId,
      card: { kind: 'decision', decisionId: 'start', ticketKey: key, prompt: 'Start export?', options: [{ id: 'yes', label: 'Start' }, { id: 'no', label: 'Later' }] } });
    expect(await attentionCards()).toContain('Start export?');
    for (const to of ['in_progress', 'blocked'] as const) {
      await ticket.transition({ key, to, ...(to === 'blocked' && { reason: 'Waiting for the format' }) });
      expect(await attentionCards()).toContain('Start export?');
    }
    await api.ticket.transition({ key, to: 'cancelled', close: true, reason: 'No longer needed' });
    expect(await attentionCards()).toBe('');
  });

  it('shows independent root-owner decisions until resolved and excludes ordinary bot replies', async () => {
    await channels.reconcileProjectChannels(['demo']);
    const channel = (await channels.getChannelByRootProject('demo'))!;
    const author = { channelId: channel.id, authorKind: 'bot' as const, authorId: channel.ownerBotId };
    const { message: root } = await api.channel.message.post({ ...author, text: 'Retry completed' });
    expect(await attentionCards()).toBe('');
    const request = { ...author, threadRootId: root.id, card: { kind: 'decision' as const, decisionId: 'format',
      prompt: 'Choose a format', summary: 'CSV can be opened directly in a spreadsheet.', options: [{ id: 'csv', label: 'CSV' }, { id: 'json', label: 'JSON' }] } };
    await expect(api.channel.card.post({ ...request, authorId: 'ticket-bot' })).rejects.toThrow();
    const { message } = await api.channel.card.post(request);
    const html = await attentionCards();
    for (const text of ['Choose a format', request.card.summary, 'CSV', '回复项目 Bot…', '在频道中查看']) expect(html).toContain(text);
    expect(html).not.toMatch(/Retry completed|<dl|<table|<textarea|line-clamp|truncate/);
    expect(html).not.toContain(`#${channel.name}`);
    await api.channel.card.action({ channelId: channel.id, messageId: message.id, action: 'resolve_decision', optionId: 'csv' });
    expect(await attentionCards()).toBe('');
  });

  // Completing Story sync does not create a delivery inbox entry.
  it('keeps a Story out of the inbox after its sync task finishes', async () => {
    await channels.reconcileProjectChannels(['exporter']);
    const { key } = await ticket.create({ title: 'Export totals', type: 'story', project: 'exporter', status: 'todo', labels: ['export'],
      description: 'Users export totals.\n\nAcceptance criteria: the CSV ends with a totals row.',
      spec_tests: [{ feature: 'Export', rule: 'totals', example: 'CSV', kind: 'example', status: 'pending' }] });
    const [task] = TicketBoard.run(dir, false, board => {
      const sessionId = 'planner-export';
      board.sync(key, 'local', undefined, undefined, { sessionId, model: 'fixture/model', entry: 'ui' });
      board.updateSession(key, { sessionId, status: 'running' }, 'session');
      const plan = board.syncPlanned(key, 'The CSV needs a totals row.', `planner:${key}`, [{ title: 'Add the totals row' }]);
      board.updateSession(key, { sessionId, status: 'completed' }, 'session');
      return plan.story_tasks!;
    });
    await ticket.transition({ key: task.key, to: 'in_progress' });
    expect(await ticket.get({ key })).toMatchObject({ status: 'in_progress', syncState: undefined });
    TicketBoard.run(dir, false, board => board.move(task.key, 'done', 'router'));
    expect(await ticket.get({ key })).toMatchObject({ status: 'in_progress', syncState: undefined });
    expect(await attentionCards()).toBe('');
  });

  it('serves a Story gallery item from the task that recorded the evidence', () => {
    const sha256 = 'a'.repeat(64);
    const item = galleryItem('REPORTS-1', { uri: 'state://evidence/REPORTS-2/run/shot.png', sha256, kind: 'screenshot', bytes: 2048 } as never);
    expect(item.src).toBe(`/api/evidence/REPORTS-2/${sha256}`);
    expect(galleryItem('REPORTS-1', { uri: 'https://example.org/shot.png', sha256, kind: 'screenshot', bytes: 2048 } as never).src)
      .toBe(`/api/evidence/REPORTS-1/${sha256}`);
  });

  it('keeps pending gates out of the inbox and rejects approval', async () => {
    const key = await reviewTicket('Check file format', true);
    await expect(ticket.instruct({ key, kind: 'approve' })).rejects.toMatchObject({ data: { code: 'approval_unavailable' } });
    expect(await attentionCards()).not.toContain('Check file format');
  });
});
