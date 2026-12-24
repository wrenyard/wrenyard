// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// L3 half of ticket-first-screen.spec.tsx: these tests start real child processes (sh, ps). The in-process cases stay in
// ticket-first-screen.spec.tsx. docs/development.md describes the test tiers.
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
    PiRuntimeService,
    RpcRouter, TicketRouterService,
    fixedBudget,
    normalizeWrenyardServiceConfig,
    registerProjectHandlers,
    registerTicketHandlers
} from '../../../tests/spec/_web-daemon';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { TicketBoard } from '../../daemon/lib/core/ticket/store.mts';
import { reviewIntentHash } from '../../daemon/lib/core/ticket/intent-tree.mts';
import { renderTerminalPng } from '../../../tests/spec/_web-daemon';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { TicketReviewCard } from '../src/renderer/pages/tickets/TicketReviewCard';
import { createWorkspaceBridge, type WorkspaceMethod, type WorkspaceResult } from '../src/workspace-bridge';
import { actOnMutation } from './react-query';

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

  it.each([null, 'preview'])('TFS_1d sends the Thread message for project %s without showing direct lifecycle controls', async project => {
    const { key } = await api.ticket.create({ title: 'Inspect the preview', project });
    await api.ticket.transition({ key, to: 'in_progress' });
    const panel = await openTicket(key);
    expect(panel.querySelector('select')).toBeNull();
    expect(panel.querySelector('[data-property="delivery"]')?.textContent).toBe(project ? '交付到：main' : '交付到：无');
    expect(panel.querySelector('[aria-label="单据决策"]')?.textContent).not.toContain('交付到');
    expect(panel.textContent).not.toMatch(/流转状态|批准 → Todo|通过 → Done|FF-Merge|Push|清理 Worktree/);
    await act(() => panel.querySelector<HTMLButtonElement>('[role="tab"][id$="-discussion"]')!.click());
    const form = panel.querySelector<HTMLFormElement>('form[data-composer]')!;
    const textarea = form.querySelector('textarea')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(textarea, 'Check the preview margins.');
      textarea.dispatchEvent(new Event('input', { bubbles: true }));
    });
    expect(textarea.value).toBe('Check the preview margins.');
    expect(form.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(false);
    await actOnMutation(cache, () => { form.requestSubmit(); });
    if (project) {
      expect(invoke).toHaveBeenCalledWith('ticket.comment', { key, body: 'Check the preview margins.' });
      expect((await api.ticket.chat.list({ key })).messages.filter(message => message.authorKind !== 'system')).toMatchObject([{ authorKind: 'user', text: 'Check the preview margins.' }]);
    } else {
      expect(invoke).toHaveBeenCalledWith('ticket.instruct', { key, kind: 'follow_up', text: 'Check the preview margins.' });
      // The model runs in a real child process. Wait for its actual turn to finish before reading the reply.
      await expect.poll(() => service.chat!.isActive(key), { timeout: 5_000, interval: 50 }).toBe(false);
      expect((await api.ticket.chat.list({ key })).messages.filter(message => message.authorKind !== 'system')).toMatchObject([
        { authorKind: 'user', text: 'Check the preview margins.' }, { authorKind: 'bot', text: 'I checked the preview.' },
      ]);
    }
    expect(invoke.mock.calls.map(([method]) => method)).not.toContain('ticket.chat.send');
    expect((await api.ticket.get({ key })).status).toBe('in_progress');
  }, 10_000);

  it('e1 shows 进行中 while a reviewed candidate awaits a channel decision', async () => {
    const { key } = await api.ticket.create({ title: 'Confirm the preview', project: 'preview' });
    TicketBoard.run(workspace, false, board => {
      board.claim(key, { todo_id: '1234abcd', worktree_id: '1234abcd', branch: 'wrenyard/1234abcd' });
      const candidate = board.handoff(key, 'a'.repeat(40));
      board.recordReview(key, 'a'.repeat(40), reviewIntentHash(candidate), {
        whatChanged: '调整预览布局。', whatVerified: '已完成自动检查。', reason: '等待频道确认。', decisionNeeded: true,
      }, []);
    });
    const panel = await openTicket(key);
    expect((await api.ticket.get({ key })).status).toBe('in_progress');
    expect(panel.textContent).toContain('进行中');
    expect(panel.textContent).not.toContain('待审核');
    const evidenceDir = process.env.WRENYARD_EVIDENCE_DIR;
    if (evidenceDir) {
      await mkdir(evidenceDir, { recursive: true });
      const status = panel.querySelector('[data-property="status"]')?.textContent ?? '进行中';
      await writeFile(join(evidenceDir, 'ticket-awaiting-decision.png'), await renderTerminalPng([
        'Ticket detail · awaiting channel decision', `Status: ${status}`, '审核结论已提交，等待频道裁决', '页面未显示待审核',
      ]));
    }
  }, 10_000);
});
