// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    PiRuntimeService,
    RpcRouter,
    TicketBoard,
    TicketRouterService,
    fixedBudget,
    normalizeWrenyardServiceConfig,
    registerProjectHandlers,
    registerTicketHandlers,
    resolveWebEvidence,
    reviewIntentHash,
    verifyAcceptanceArtifact,
} from '../../../tests/spec/_web-daemon';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { TicketReviewCard } from '../src/renderer/pages/tickets/TicketReviewCard';
import { createWorkspaceBridge, type WorkspaceMethod, type WorkspaceResult } from '../src/workspace-bridge';

const { act } = React;
const generation = 1;
let workspace: string;
let rpc: RpcRouter;
let cache: QueryClient;
let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
let service: TicketRouterService;
const invoke = vi.fn((method: WorkspaceMethod, params: unknown) => rpc.invoke(method, params ?? {}));
const api = createWorkspaceBridge((method, params) => invoke(method, params) as Promise<WorkspaceResult<typeof method>>);
const screenshot = join(import.meta.dirname, '../../../docs/images/agents.png');

beforeEach(async ({ onTestFinished }) => {
  workspace = await mkdtemp(join(await realpath(tmpdir()), 'ticket-first-screen-'));
  vi.stubEnv('WRENYARD_STATE_HOME', join(workspace, 'state'));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(workspace, 'pi'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  invoke.mockClear();
  const model = join(workspace, 'model.mjs');
  await writeFile(model, `#!${process.execPath}
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'I checked the preview.' }], stopReason: 'stop' } }));
console.log(JSON.stringify({ type: 'agent_end', messages: [] }));
`, { mode: 0o755 });
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'fixture/model', reasoningEffort: 'low' } } }, { configDir: workspace });
  const runtime = new PiRuntimeService({ readConfig: config, resolveExecutable: async () => model });
  service = new TicketRouterService(workspace, config, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerProjectHandlers(rpc, { workspaceRoot: workspace });
  registerTicketHandlers(rpc, service, runtime, config);
  cache = new QueryClient();
  container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  onTestFinished(async () => {
    await act(() => root.unmount());
    container.remove();
    cache.clear();
    await service.stop();
    await runtime.shutdown();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(workspace, { recursive: true, force: true });
  });
});

async function openTicket(key: string, inbox = false, layout: 'regular' | 'compact' = 'regular') {
  const queryKey = ['workspace', generation, 'ticket', key];
  const ticket = await cache.fetchQuery({ queryKey, queryFn: () => api.ticket.get({ key }) });
  await cache.fetchQuery({ queryKey: [...queryKey, 'chat'], queryFn: () => api.ticket.chat.list({ key }) });
  await cache.fetchQuery({ queryKey: [...queryKey, 'sessions'], queryFn: () => api.ticket.session.list({ key }) });
  await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}>
    {renderPanelContent({ view: 'ticket', generation, ticketKey: key }, api, null)}
    {inbox && <div aria-label="收件箱"><TicketReviewCard ticket={ticket} api={api} generation={generation} refresh={api.ticket.list} /></div>}
  </LayoutProvider></QueryClientProvider>));
  return container.querySelector('article')!;
}

// Three-column workbench spec §7 and decision-first ticket and inbox spec §6.1 and §6.3.
describe('Ticket first screen', () => {
  it.each(['regular', 'compact'] as const)('TFS_1a shows the inbox decision and verified screenshot first in the %s workbench', async layout => {
    const { key } = await api.ticket.create({ title: 'Verify the preview', description: 'The whole preview fits.', project: 'sample',
      spec_tests: [{ feature: 'Preview', rule: 'Layout', example: 'Canvas fits', kind: 'example', status: 'passed' }] });
    const todoId = '0123abcd';
    const candidate = 'a'.repeat(40);
    const directory = join(workspace, 'state', 'evidence', key, todoId);
    await mkdir(directory, { recursive: true });
    const path = join(directory, 'preview.png');
    await copyFile(screenshot, path);
    const artifact = { ...await verifyAcceptanceArtifact(path, directory), uri: `state://evidence/${key}/${todoId}/preview.png` };
    TicketBoard.run(workspace, false, board => {
      board.claim(key, { todo_id: todoId, worktree_id: todoId, branch: 'preview' });
      board.handoff(key, candidate);
      board.recordReview(key, candidate, reviewIntentHash(board.view(key)), {
        whatChanged: 'Adjusted the preview size.', whatVerified: 'Checked the layout.', reason: 'Confirm the screenshot.', decisionNeeded: true,
        options: [{ id: 'approve', label: '接受画布', kind: 'approve' }, { id: 'rework', label: '调整画布', kind: 'rework' }],
      }, [artifact]);
    });
    const panel = await openTicket(key, true, layout);
    const card = panel.querySelector('[aria-label="单据决策"]')!;
    const inboxCard = container.querySelector('[aria-label="收件箱"] [aria-label="单据决策"]')!;
    const properties = panel.querySelector('[aria-label="单据摘要"]')!;
    const description = panel.querySelector('[aria-label="描述"]')!;
    expect(properties.compareDocumentPosition(card) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(card.compareDocumentPosition(description) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(description.querySelector('img, video')).toBeNull();
    expect(card.closest('details')).toBeNull();
    expect(panel.querySelector('[aria-label="单据进度"]')).toBeNull();
    const capture = card.querySelector<HTMLImageElement>('[aria-label="验收证据"] img')!;
    const evidenceUrl = `/api/evidence/${key}/${artifact.sha256}`;
    expect(capture.getAttribute('src')).toBe(`${evidenceUrl}?w=320`);
    expect(capture.getAttribute('src')).toBe(inboxCard.querySelector('img')?.getAttribute('src'));
    const media = await resolveWebEvidence(capture.src, () => workspace);
    expect(await readFile(media!.path)).toEqual(await readFile(screenshot));
    // Self-contained minimal decision card spec §3.4 also applies to the reused card.
    expect(card.querySelector('[aria-label="验收门禁"]')).toBeNull();
    expect(panel.querySelector('[role="tab"][aria-selected="true"]')?.textContent).toMatch(/^讨论/);
    expect(card.querySelector('[aria-label="Bot 选项"]')?.textContent).toBe(inboxCard.querySelector('[aria-label="Bot 选项"]')?.textContent);
    // The thread carries the report's evidence as a card that opens the same verified screenshot.
    await act(() => panel.querySelector<HTMLButtonElement>('[role="tab"][id$="-discussion"]')!.click());
    const thread = panel.querySelector('[aria-label="Thread"]')!;
    expect(thread.querySelector('[data-card-kind="evidence"]')).toBeTruthy();
    const evidence = (await api.ticket.chat.list({ key })).messages.find(message => message.text.startsWith('**验收报告**'))!.cards![0];
    if (evidence.kind !== 'evidence') throw new Error('Expected the evidence card');
    expect(renderToStaticMarkup(<QueryClientProvider client={cache}>{renderPanelContent({ view: 'evidence', generation, card: evidence }, api, null)}</QueryClientProvider>))
      .toContain(`src="${evidenceUrl}?w=1080"`);
  });

  it('TFS_1b shows progress in the properties above requirements while verification is pending', async () => {
    const { key } = await api.ticket.create({ title: 'Export the preview', description: 'Readers can export the preview.', project: 'sample',
      spec_tests: [{ feature: 'Preview', rule: 'Export', example: 'PNG downloads', kind: 'example', status: 'pending', command: 'true' }] });
    const panel = await openTicket(key);
    const properties = panel.querySelector('[aria-label="单据摘要"]')!;
    const selected = () => panel.querySelector('[role="tab"][aria-selected="true"]')?.textContent;
    expect(selected()).toMatch(/^讨论/);
    TicketBoard.run(workspace, false, board => {
      board.claim(key, { todo_id: '0123abcd', worktree_id: '0123abcd', branch: 'preview' });
      board.handoff(key, 'b'.repeat(40));
    });
    await act(() => cache.invalidateQueries({ queryKey: ['workspace', generation, 'ticket', key], exact: true }));
    await act(async () => vi.waitFor(() => expect(properties.querySelector('[data-property="delivery"]')?.getAttribute('title')).toContain('工作分支 preview → main')));
    expect(properties.querySelector('[data-property="delivery"]')?.textContent).toBe('交付到：main');
    expect(properties.textContent).not.toMatch(/第\s*\d+\s*轮/);
    expect(selected()).toMatch(/^讨论/);
    expect(panel.querySelector('[aria-label="描述"]')?.textContent).toContain('Readers can export the preview.');
    await act(() => panel.querySelector<HTMLButtonElement>('[role="tab"][id$="-verification"]')!.click());
    expect(panel.querySelector('[aria-label="自动化测试"] h3')?.textContent).toContain('0/1');
    expect(panel.querySelector('[aria-label="单据进度"]')).toBeNull();
    expect(panel.querySelector('[aria-label="单据决策"], [aria-label="单据上下文"]')).toBeNull();
    expect(panel.textContent).not.toMatch(/单据上下文|验收证据 ·|技术细节|PNG downloads/);
  });

  it.each([12, 20])('TFS_1c renders all %i description lines without a disclosure', async lines => {
    const description = Array.from({ length: lines }, (_, index) => `- Requirement ${index + 1}`).join('\n') + '\n';
    const { key } = await api.ticket.create({ title: 'List requirements', description });
    const panel = await openTicket(key);
    const section = panel.querySelector('[aria-label="描述"]')!;
    expect(section.querySelector('details')).toBeNull();
    expect(section.querySelector('li:last-child')?.textContent).toBe(`Requirement ${lines}`);
    expect(section.querySelectorAll('li')).toHaveLength(lines);
  });

  it.each([false, true])('shows only the read-only default branch with legacy auto_push=%s', async auto_push => {
    const directory = join(workspace, 'projects', 'sample');
    await mkdir(directory, { recursive: true });
    const branch = 'release/stable';
    const host = auto_push ? `${hostname()}.unmapped.invalid` : hostname();
    await writeFile(join(directory, 'sample.fmproj'), JSON.stringify({ name: 'sample', description: 'Sample',
      hosts: { [host]: workspace }, git: { default_branch: branch, auto_push } }));
    const { key } = await api.ticket.create({ title: 'Inspect the preview', project: 'sample' });
    const panel = await openTicket(key);
    const delivery = panel.querySelector('[data-property="delivery"]')!;
    expect(delivery.textContent).toBe(`交付到：${branch}`);
    expect(delivery.querySelector('select, [aria-label="推送目标"]')).toBeNull();
    expect(delivery.querySelector('.font-mono')?.textContent).toBe(branch);
  });
});
