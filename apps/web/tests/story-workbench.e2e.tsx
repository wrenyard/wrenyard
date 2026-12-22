// Source: project bot sync orchestration specification. A subtask runs with its task; the Story lists every task planned under it.
import { Window } from 'happy-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { WrenyardIpcClient } from '@wrenyard/control';
import { createTicketDaemon, runCli } from '../../cli/tests/ticket-daemon';
import { TicketBoard } from '../../../tests/spec/_web-daemon';
import { TicketWorkbench } from '../src/renderer/pages/tickets/TicketWorkbench';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';

it('SOB_1j redirects subtask session commands to their task and lists planned tasks on the Story', async () => {
  const { workspace, config, socket, start } = createTicketDaemon();
  await start();
  const { story, child, leaf } = TicketBoard.run(workspace, false, board => {
    const story = board.create({ type: 'story', title: 'Export report', description: '## 验收标准\n- Export the report as CSV.', status: 'todo' });
    const child = board.create({ type: 'task', parent: story.key, title: 'Generate report' });
    const leaf = board.create({ type: 'subtask', parent: child.key, title: 'Write CSV', description: 'Include totals' });
    board.move(story.key, 'in_progress', 'router');
    for (const sessionId of ['initial', 'verify']) board.addSession(story.key, { sessionId, kind: 'worker', model: 'worker', status: 'completed' }, 'session');
    return { story: board.view(story.key), child, leaf };
  });
  for (const action of [['list'], ['add', 'new', '--model', 'worker'], ['update', 'old', '--status', 'completed']]) {
    const result = await runCli(['ticket', 'session', leaf.key, ...action, '--config', config, '--json']);
    expect(result.code).toBe(1);
    expect(JSON.parse(result.stderr)).toMatchObject({ code: 'use_story', story: child.key });
  }
  const browser = new Window({ url: 'app://localhost/index.html' });
  vi.stubGlobal('window', browser);
  vi.stubGlobal('document', browser.document);
  vi.stubGlobal('HTMLElement', browser.HTMLElement);
  vi.stubGlobal('Element', browser.Element);
  const client = new WrenyardIpcClient({ path: socket });
  const methods: string[] = [];
  const api = createWorkspaceBridge((method, params) => {
    methods.push(method);
    return client.request<WorkspaceResult<typeof method>>(method, params ?? {});
  });
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const page = document.body.appendChild(document.createElement('div'));
  const root = createRoot(page);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const render = async (key: string) => {
    const queryKey = ['workspace', 1, 'ticket', key];
    await cache.fetchQuery({ queryKey, queryFn: () => api.ticket.get({ key }) });
    await React.act(() => root.render(<QueryClientProvider client={cache}><TicketWorkbench api={api} ticketKey={key} generation={1} /></QueryClientProvider>));
  };
  try {
    await render(leaf.key);
    expect(page.querySelector('[id$="-discussion-panel"]')?.textContent).toContain(`打开执行父单 ${child.key}`);
    await React.act(() => page.querySelector<HTMLButtonElement>('[role="tab"][id$="-related"]')!.click());
    const parent = page.querySelector('[aria-label="相关单据"]')!;
    expect(parent.textContent).toContain(child.key);
    expect(parent.textContent).toContain('随父单执行');
    expect(page.textContent).toContain('Include totals');
    // Source: three-column workbench spec §7. Subtasks access shared discussion and sessions through their execution parent.
    expect(Array.from(page.querySelectorAll('[role="tab"]'), tab => tab.textContent)).toEqual(['讨论', '会话', '测试', '变更', '附件', '相关单据']);
    expect(page.querySelector('[aria-label="Thread"], textarea, [aria-label="单据决策"]')).toBeNull();
    await React.act(() => page.querySelector<HTMLButtonElement>('[role="tab"][id$="-sessions"]')!.click());
    await React.act(() => page.querySelector<HTMLButtonElement>('[id$="-sessions-panel"] button')!.click());
    expect(getSidePanelState()).toMatchObject({ view: 'ticket', ticketKey: child.key });
    await render(story.key);
    expect(page.querySelector('[role="tablist"]')).toBeNull();
    expect(page.querySelector('[aria-label="描述"]')?.textContent).toContain('Export the report as CSV.');
    expect(page.querySelector('[aria-label="相关单据"]')?.textContent).toMatch(/Generate report.*Write CSV/);
    // A Story has no conversation with the ticket Bot; its own sessions are listed like those of a task.
    expect(page.querySelector('[aria-label="Thread"], textarea')).toBeNull();
    expect(methods).not.toContain('ticket.chat.list');
    expect(page.querySelectorAll('[data-session-id]')).toHaveLength(2);
  } finally {
    await React.act(() => root.unmount());
    cache.clear(); client.close(); page.remove(); closeSidePanel(); await browser.happyDOM.close(); vi.unstubAllGlobals();
  }
});
