// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Tasks under a Story or Epic are reached from the detail page.
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { QueryClient, QueryClientProvider, useQuery } from '@tanstack/react-query';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
import {
  ChannelStore,
  ChannelTicketBridge,
  PiRuntimeService,
  RpcRouter,
  TicketRouterService,
  fixedBudget,
  normalizeWrenyardServiceConfig,
  registerChannelHandlers,
  registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { setAllNodes } from '../src/renderer/pages/board/intent-tree-collapse';
import { BoardPage } from '../src/renderer/pages/board/BoardPage';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { closeSidePanel, useSidePanelState } from '../src/renderer/lib/side-panel';
import { LayoutProvider } from '../src/renderer/lib/layout';

let rpc: RpcRouter, service: TicketRouterService, dir: string, cache: QueryClient, root: Root;
const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
const transport = vi.hoisted(() => ({ current: undefined as typeof api | undefined }));
transport.current = api;
vi.mock('../src/renderer/lib/desktop', async importOriginal => ({ ...await importOriginal<object>(),
  onViewChanged: vi.fn(), onCommandAction: vi.fn(), onNotificationShow: vi.fn(), get shell() { return transport.current; },
}));
const generation = 1;
const original = '导出报告';
let key: string, epicKey: string;

function WorkspaceViews() {
  const tickets = useQuery({ queryKey: ['workspace', generation, 'tickets'], queryFn: () => api.ticket.list() });
  const target = useSidePanelState();
  return <>
    <main>{tickets.data && <BoardPage tickets={tickets.data} generation={generation} />}</main>
    <aside>{target.view === 'ticket' && !target.channelPanel && renderPanelContent(target, api, null)}</aside>
  </>;
}
const board = () => document.querySelector('main')!;
const panel = () => document.querySelector('aside')!;
const button = (scope: ParentNode, name: string) => Array.from(scope.querySelectorAll('button')).find(el => (el.getAttribute('aria-label') ?? el.textContent) === name);
const click = (el: HTMLElement) => React.act(() => el.click());
async function wait(check: () => void) {
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    await React.act(() => new Promise<void>(resolve => setTimeout(resolve, 10)));
    try { check(); return; } catch { /* Wait for the next render. */ }
  }
  check();
}
async function mount() {
  await React.act(() => root.render(<QueryClientProvider client={cache}>
    <LayoutProvider value="regular"><WorkspaceViews /></LayoutProvider>
  </QueryClientProvider>));
  const entry = () => board().querySelector<HTMLButtonElement>(`[data-intent-row] button[title="${original}"]`);
  await wait(() => expect(entry(), board().textContent ?? '').toBeTruthy());
  await click(entry()!);
  await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(original));
}

beforeEach(async () => {
  setAllNodes(false);
  dir = mkdtempSync(join(tmpdir(), 'intent-ui-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig: config });
  const channels = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  const bridge = new ChannelTicketBridge(dir, channels, error => { throw error; });
  service = new TicketRouterService(dir, config, await fixedBudget(), runtime, bridge);
  rpc = new RpcRouter();
  registerChannelHandlers(rpc, channels, bridge);
  registerTicketHandlers(rpc, service, runtime, config);
  await channels.reconcileProjectChannels(['demo']);
  epicKey = (await api.ticket.create({ project: 'demo', title: '报告', type: 'epic' })).key;
  key = (await api.ticket.create({ project: 'demo', title: original, type: 'story', parent: epicKey })).key;
  cache = new QueryClient();
  root = createRoot(document.body.appendChild(document.createElement('div')));
});
afterEach(async () => {
  await React.act(() => root.unmount());
  cache.clear(); closeSidePanel(); document.body.replaceChildren();
  await service.stop(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); rmSync(dir, { recursive: true, force: true });
});

it('opens each child ticket from the Story detail', async () => {
  const children = [];
  for (const type of ['task', 'subtask', 'bug'] as const) children.push(await api.ticket.create({ title: type, type, parent: key }));
  await mount();
  // Reopen the Story detail for each of its work items.
  const storyEntry = () => button(board(), `打开 ${key}`)!;
  for (const child of children) {
    await click(storyEntry());
    const entry = () => {
      return Array.from(panel().querySelectorAll<HTMLButtonElement>('button')).find(el => el.textContent?.includes(child.key) && el.textContent.includes(child.title));
    };
    await wait(() => expect(entry()).toBeTruthy());
    await click(entry()!);
    await wait(() => expect(panel().querySelector('h3')?.textContent).toBe(child.title));
  }
});
