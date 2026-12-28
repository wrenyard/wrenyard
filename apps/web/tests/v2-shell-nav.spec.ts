import {
  ChannelStore,
  PiRuntimeService,
  RpcRouter,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerChannelHandlers,
  registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
// Source: V2 Spec 04, Web workspace shell and navigation.
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { hasInboxDecision } from '@wrenyard/protocol/channel';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { Window } from 'happy-dom';
import { DEFAULT_SHELL_PAGE, isShellPage, RETIRED_SHELL_PAGES } from '../src/shell-contract';
import { createWorkspaceBridge, WORKSPACE_METHODS, type WorkspaceResult } from '../src/workspace-bridge';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { WorkQueue } from '../src/renderer/pages/board/WorkQueue';
import { groupWork, needsReview } from '../src/renderer/pages/board/model';
import { openWorkspaceDeepLink } from '../src/renderer/app/useWorkspace';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { PRIMARY_NAV } from '../src/renderer/app/nav';
import { ChannelDirectory } from '../src/renderer/app/ChannelDirectory';
import { setAllNodes } from '../src/renderer/pages/board/intent-tree-collapse';

vi.mock('../src/renderer/lib/desktop', async original => ({
  ...await original<object>(), onViewChanged: vi.fn(), onCommandAction: vi.fn(), onNotificationShow: vi.fn(),
}));

function renderNav(page: 'channel' | 'dm') {
  return renderToStaticMarkup(createElement(ChannelDirectory, {
    page, selectedId: page === 'channel' ? 'ch-design' : 'designer',
    channels: [{ id: 'ch-design', name: 'design-tools', rootProject: 'design-tools', ownerBotId: 'design-tools-bot', memberBotIds: ['design-tools-bot'], createdAt: '' }],
    bots: [{ id: 'designer', name: 'Designer', primary: false }],
    channelsFailed: false, botsFailed: false,
    onSelect: vi.fn(),
  }));
}

describe('Web workspace navigation', () => {
  it('defaults to Work and exposes Work, Projects, Channel and Automation in primary navigation', () => {
    expect(DEFAULT_SHELL_PAGE).toBe('work');
    expect(PRIMARY_NAV.map(({ id, label }) => [id, label])).toEqual([['work', '工作'], ['projects', '项目'], ['channel', '频道'], ['automation', '自动化']]);
    for (const page of ['work', 'projects', 'channel', 'automation', 'dm']) expect(isShellPage(page)).toBe(true);
    for (const page of [...RETIRED_SHELL_PAGES, 'needs-review', 'board', 'tasks']) expect(isShellPage(page)).toBe(false);
  });

  // Source: three-column workbench spec §6.3.
  it.each([['board', 'projects'], ['tasks', 'work'], ['needs-review', 'work']])('opens a ticket from /%s in /%s', (page, destination) => {
    const browser = new Window({ url: `https://example.test/${page}?ticket=TKT-7&layout=compact#detail` });
    vi.stubGlobal('window', browser);
    vi.stubGlobal('history', browser.history);
    try {
      openWorkspaceDeepLink(3);
      expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: 'TKT-7', generation: 3 });
      expect(browser.location.pathname).toBe(`/${destination}`);
      expect(browser.location.search).toBe('?layout=compact&ticket=TKT-7');
      expect(browser.history.length).toBe(2);
      expect(browser.location.hash).toBe('#detail');
    } finally {
      closeSidePanel();
      vi.unstubAllGlobals();
    }
  });

  // Source: Decision-first inbox spec §5.1 and the explicit human decision requirement.
  it('counts only unresolved decisions and explicit human review requests after the gates finish', () => {
    const status = 'in_progress';
    const held = { status, meta: { awaiting_decision: {} } };
    const requested = { status, meta: { ...held.meta, review_summary: { decisionNeeded: true } } };
    const card = { status, needsHumanDecision: true, decisionCard: { card: {} } };
    expect(needsReview({ status })).toBe(false);
    expect(needsReview(held)).toBe(false);
    expect(needsReview(requested)).toBe(true);
    expect(hasInboxDecision(card)).toBe(true);
    expect(hasInboxDecision({ ...card, decisionCard: { card: { resolvedOptionId: 'yes' } } })).toBe(false);
    expect(hasInboxDecision({ ...held, needsHumanDecision: true })).toBe(true);
    for (const gate of [{ spec_summary: { pending: 1 } }, { meta: { ...requested.meta, review_required: true } }]) {
      expect(needsReview({ ...requested, ...gate })).toBe(false);
      expect(hasInboxDecision({ ...held, needsHumanDecision: true, ...gate })).toBe(false);
      // An unanswered question of the project Bot waits at every stage of an open ticket.
      expect(hasInboxDecision({ ...card, ...gate })).toBe(true);
    }
    for (const open of ['backlog', 'todo', 'in_progress', 'blocked']) expect(hasInboxDecision({ ...card, status: open })).toBe(true);
    for (const closed of ['done', 'cancelled']) expect(hasInboxDecision({ ...card, status: closed })).toBe(false);
  });

  it.each(['channel', 'dm'] as const)('marks the selected %s and renders clean bot rows without model tooltips', page => {
    const html = renderNav(page);
    expect(html).toMatch(/aria-label="Channels"[^]*aria-label="机器人"/);
    expect(html).not.toContain('Design review');
    expect(html).not.toContain('example/design');
    expect(html).not.toContain('designer');
    const active = html.match(/<button[^>]*aria-current="page"[^>]*>[\s\S]*?<\/button>/g);
    expect(active).toHaveLength(1);
    expect(active![0]).toContain(page === 'dm' ? '>Designer<' : '>design-tools<');
  });

  // Source: the December 4 decision to remove redundant sidebar channel subtitles.
  it('lists project channels without project or owner subtitles or a creation form', () => {
    expect(renderNav('channel')).not.toMatch(/根项目|负责机器人|新建频道|频道名称/);
  });

});

describe('Web workspace bridge', () => {
  it('exposes a matching nested Web bridge function for every allowlisted daemon method', async () => {
    const invoke = vi.fn(async () => { throw new Error('transport closed'); });
    const facade = createWorkspaceBridge(invoke);
    for (const method of WORKSPACE_METHODS) {
      let leaf: unknown = facade;
      for (const key of method.split('.')) leaf = (leaf as Record<string, unknown>)[key];
      expect(leaf).toBeTypeOf('function');
      const input = {};
      await expect((leaf as (params: object) => Promise<unknown>)(input)).rejects.toThrow('transport closed');
      expect(invoke).toHaveBeenLastCalledWith(method, input);
    }
  });

  it('reads review transitions, router capacity and ticket sessions from the daemon services', async () => {
    const dir = await mkdtemp(join(tmpdir(), '.board-'));
    vi.stubEnv('WRENYARD_STATE_HOME', join(dir, 'state'));
    try {
      const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
      const runtime = new PiRuntimeService({ readConfig: config });
      const service = new TicketRouterService(dir, config, await fixedBudget(3), runtime);
      const rpc = new RpcRouter();
      registerTicketHandlers(rpc, service, runtime, config);
      const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
      const { key } = await api.ticket.create({ title: 'Review the design', status: 'todo' });
      await api.ticket.transition({ key, to: 'in_progress' });
      // A Story stays in the primary intent list; a parentless task does not.
      const other = await api.ticket.create({ title: 'Clarify the scope', type: 'story' });
      await api.ticket.transition({ key: other.key, to: 'in_progress' });
      const board = await api.ticket.list();
      const cache = new QueryClient();
      const review = renderToStaticMarkup(createElement(QueryClientProvider, { client: cache },
        createElement(WorkQueue, { tickets: board, work: groupWork(board), generation: 0, api })));
      expect(review).toContain('工作中（1）');
      expect(review).not.toContain('需要关注');
      expect(review).toContain('Review the design');
      expect(review).not.toContain('Clarify the scope');
      setAllNodes(false);
      cache.setQueryData(['workspace', 0, 'intent-tree', { includeArchived: false }], await api.ticket.tree({ includeArchived: false }));
      const tree = renderToStaticMarkup(createElement(QueryClientProvider, { client: cache },
        createElement(BoardPage, { tickets: board, generation: 0, api })));
      expect(tree).toContain('<ul aria-label="项目页面"');
      expect(tree).not.toMatch(/aria-label="同步 TKT-2"|data-sync-state/);
      expect(tree).not.toMatch(/未同步|已同步|已漂移/);
      cache.clear();
      await api.ticket.transition({ key: other.key, to: 'cancelled', reason: 'Scope changed' });
      await expect(api.ticket.reopen({ key: other.key })).rejects.toThrow('Story 流转为强制单向');
      await api.ticket.rework({ key, text: 'Revise design' });
      expect((await api.ticket.list()).filter(needsReview)).toEqual([]);
      expect(await api.router.status()).toMatchObject({ active: 0, limit: 3, max: 8, controller: { open: true } });
      expect(await api.ticket.session.list({ key })).toEqual([]);
      await expect(api.ticket.session.events({ key, sessionId: 'missing' })).rejects.toThrow();
    } finally {
      setAllNodes(true);
      vi.unstubAllEnvs();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('round-trips channel creation and selection through the Web bridge and daemon protocol', async () => {
    const dir = await mkdtemp(join(tmpdir(), '.channels-'));
    const rpc = new RpcRouter();
    registerChannelHandlers(rpc, new ChannelStore({ workspaceRoot: dir, stateRoot: dir }));
    try {
      const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
      expect(await api.channel.list()).toEqual({ channels: [], unreadChannelIds: [] });
      await expect(api.channel.create({ name: 'design', ownerBotId: ' ' })).rejects.toThrow();
      const first = await api.channel.create({ name: 'design', ownerBotId: 'owner' });
      const second = await api.channel.create({ name: 'review', ownerBotId: 'reviewer' });
      expect((await api.channel.list()).channels).toHaveLength(2);
      expect(await api.channel.get({ channelId: second.channel.id })).toEqual(second);
      expect(await api.channel.get({ channelId: first.channel.id })).toEqual(first);
      const channelId = first.channel.id;
      const { message } = await api.channel.message.post({ channelId, authorKind: 'bot', authorId: 'owner', text: 'The design is ready.' });
      expect((await api.channel.list()).unreadChannelIds).toEqual([channelId]);
      expect(await api.channel.read.mark({ channelId })).toEqual({ channelId, cursor: { messageId: message.id, createdAt: message.createdAt } });
      expect((await api.channel.list()).unreadChannelIds).toEqual([]);
      await expect(api.channel.create({ name: 'DESIGN', ownerBotId: 'owner' })).rejects.toThrow();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
