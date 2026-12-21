// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import {
    ChannelStore,
    ChannelTicketBridge,
    PiRuntimeService,
    RpcRouter,
    TicketBoard,
    TicketRouterService,
    fixedBudget,
    normalizeWrenyardServiceConfig,
    registerChannelHandlers,
    registerTicketHandlers,
    renderTerminalPng,
    reviewIntentHash,
} from '../../../tests/spec/_web-daemon';
import type { TicketReviewSummary } from '@wrenyard/protocol/workspace';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { TicketReviewCard } from '../src/renderer/pages/tickets/TicketReviewCard';
import { createWorkspaceBridge, type WorkspaceMethod, type WorkspaceResult } from '../src/workspace-bridge';
import { actOnMutation } from './react-query';

const { act } = React;
let workspace: string;
let rpc: RpcRouter;
let cache: QueryClient;
const invoke = vi.fn((method: WorkspaceMethod, params: unknown) => rpc.invoke(method, params ?? {}));
const api = createWorkspaceBridge((method, params) => invoke(method, params) as Promise<WorkspaceResult<typeof method>>);
const verdict = {
  headline: 'Approve the canvas preview after the toolbar and footer were aligned',
  question: 'Do the preview controls remain visible when the toolbar wraps on a narrow screen?',
  whatChanged: 'Full change report.', whatVerified: 'Full verification report.', reason: 'Full review rationale.', decisionNeeded: true,
};

beforeEach(async ({ onTestFinished }) => {
  workspace = await mkdtemp(join(tmpdir(), 'inbox-decision-card-'));
  vi.stubEnv('WRENYARD_STATE_HOME', join(workspace, 'state'));
  vi.stubEnv('PI_CODING_AGENT_DIR', join(workspace, 'pi'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  invoke.mockClear();
  const model = join(workspace, 'model.mjs');
  await writeFile(model, `#!${process.execPath}
console.log(JSON.stringify({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'The preview fits.' }], stopReason: 'stop' } }));
console.log(JSON.stringify({ type: 'agent_end', messages: [] }));
`, { mode: 0o755 });
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace },
    models: { default: { model: 'stub/model', reasoningEffort: 'low' } } }, { configDir: workspace });
  const runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => model });
  const channels = new ChannelStore({ workspaceRoot: workspace, stateRoot: workspace });
  const bridge = new ChannelTicketBridge(workspace, channels, error => { throw error; });
  const service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime, bridge);
  rpc = new RpcRouter();
  registerChannelHandlers(rpc, channels, bridge);
  registerTicketHandlers(rpc, service, runtime, readConfig);
  cache = new QueryClient();
  onTestFinished(async () => {
    cache.clear();
    await service.stop();
    await runtime.shutdown();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(workspace, { recursive: true, force: true });
  });
});

async function mount(cleanup: (fn: () => Promise<void>) => void, { options, screenshot = false, autoPush = false, review }: {
  options?: TicketReviewSummary['options']; screenshot?: boolean; autoPush?: boolean; review?: Partial<TicketReviewSummary>;
} = {}) {
  if (autoPush) {
    const project = join(workspace, 'projects', 'sample');
    await mkdir(project, { recursive: true });
    await writeFile(join(project, 'sample.fmproj'), 'name: sample\ndescription: Sample project\ngit:\n  default_branch: release\n  auto_push: true\n');
  }
  const { key } = await api.ticket.create({ title: 'Verify the canvas', project: 'sample',
    spec_tests: [{ feature: 'Preview', rule: 'Scale', example: 'Canvas fits', kind: 'example', status: 'passed' }] });
  const candidate = 'a'.repeat(40);
  const capture = { kind: 'screenshot' as const, uri: `state://evidence/${key}/capture/preview.png`, sha256: 'b'.repeat(64),
    bytes: (await renderTerminalPng(['Canvas preview'])).length };
  TicketBoard.run(workspace, false, board => {
    board.claim(key, { todo_id: 'abcd0123', worktree_id: 'abcd0123', branch: 'review-preview' });
    board.handoff(key, candidate);
    board.recordReview(key, candidate, reviewIntentHash(board.view(key)), { ...verdict, options, ...review }, screenshot ? [capture] : []);
  });
  const ticket = await api.ticket.get({ key });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  cleanup(async () => { await act(() => root.unmount()); container.remove(); });
  await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value="regular">
    <TicketReviewCard ticket={ticket} api={api} generation={1} refresh={() => api.ticket.list()} />
  </LayoutProvider></QueryClientProvider>));
  const card = container.querySelector('article')!;
  return { key, card, options: () => Array.from(card.querySelectorAll<HTMLButtonElement>('[aria-label="Bot 选项"] button')) };
}

// Decision-first inbox spec §5.4.
describe('Inbox decision card', () => {
  // Source: Self-contained minimal decision card spec §3.1–5.
  it('shows the complete review title and question, evidence and decision controls in order', async ({ onTestFinished }) => {
    const { card, key } = await mount(onTestFinished, { screenshot: true });
    expect(Array.from(card.children).map(node => node.getAttribute('aria-label') ?? node.tagName)).toEqual([
      'HEADER', '验收问题', '验收证据', 'Bot 选项', 'FORM',
    ]);
    expect(card.querySelector('h3 button > span:last-child')?.textContent).toBe(`${key} · ${verdict.headline}`);
    expect(card.querySelector('[aria-label="验收问题"]')?.textContent).toBe(verdict.question);
    expect(card.querySelector('[aria-label="验收证据"] img')?.getAttribute('src')).toBe(`/api/evidence/${key}/${'b'.repeat(64)}?w=320`);
    expect(card.querySelector('details, select, table, [aria-label="验收门禁"], .truncate, [class*="line-clamp"]')).toBeNull();
    expect(card.textContent).not.toMatch(/交付到|技术细节|会话记录|FF-Merge|通过 → Done|Full (change|verification|review)/);
  });

  // Source: Self-contained minimal decision card spec §3.1. A headline can arrive without a question.
  it.each([
    [verdict.reason, `${verdict.whatChanged}；${verdict.reason}`],
    [` ${verdict.whatChanged} `, verdict.whatChanged],
  ])('retains the delivery context once when the question is missing and the reason is %j', async (reason, explanation) => {
    const { card } = await mount(onTestFinished, { review: { question: undefined, reason } });
    expect(card.querySelector('h3')?.textContent).toContain(verdict.headline);
    expect(card.querySelector('[aria-label="验收问题"]')?.textContent).toBe(explanation);
  });

  // Source: Self-contained minimal decision card spec §3.4.
  it('omits the delivery target even when its project default pushes automatically', async ({ onTestFinished }) => {
    const { card } = await mount(onTestFinished, { autoPush: true });
    expect(card.textContent).not.toMatch(/交付到|自动推送|release/);
    expect(card.querySelector('select')).toBeNull();
  });

  it('IDC_1b omits the evidence strip when there are no screenshots or videos', async ({ onTestFinished }) => {
    const { card } = await mount(onTestFinished);
    expect(card.querySelector('[aria-label="验收证据"], img, video')).toBeNull();
    expect(card.querySelector('h3')?.textContent).toContain(verdict.headline);
    expect(card.querySelector('form input:not([type="file"])')).toBeTruthy();
    expect(card.querySelector('textarea')).toBeNull();
  });

  it('IDC_1c uses the default choices only when the Bot supplies none', async ({ onTestFinished }) => {
    const { options } = await mount(onTestFinished);
    expect(options().map(button => button.textContent)).toEqual(['批准交付', '打回返工']);
  });

  it('IDC_1c routes a custom Bot option to its ticket instruction', async ({ onTestFinished }) => {
    const { key, options } = await mount(onTestFinished, { options: [
      { id: 'see', label: '解释尺寸', kind: 'option' }, { id: 'accept', label: '接受画布', kind: 'approve' },
      { id: 'redo', label: '调整画布', kind: 'rework' }, { id: 'context', label: '查看对比', kind: 'option' },
    ] });
    expect(options().map(button => button.textContent)).toEqual(['解释尺寸', '接受画布', '调整画布', '查看对比']);
    await actOnMutation(cache, () => { options()[0].click(); });
    expect(invoke).toHaveBeenCalledWith('ticket.instruct', { key, kind: 'option', optionId: 'see', text: '解释尺寸' });
    expect((await api.ticket.chat.list({ key })).messages.find(message => message.authorKind === 'user')).toMatchObject({ text: '解释尺寸' });
  });

  it('IDC_1d sends Enter as a follow-up to the ticket Bot', async ({ onTestFinished }) => {
    const { key, card } = await mount(onTestFinished);
    const input = card.querySelector('input')!;
    await act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, '  What scale did you verify?  ');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await act(() => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true })); });
    expect(invoke.mock.calls.map(([method]) => method)).not.toContain('ticket.instruct');
    await actOnMutation(cache, () => { input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })); });
    expect(invoke).toHaveBeenCalledWith('ticket.instruct', { key, kind: 'follow_up', text: 'What scale did you verify?' });
    expect(invoke.mock.calls.map(([method]) => method)).not.toContain('ticket.botReply');
  });
});
