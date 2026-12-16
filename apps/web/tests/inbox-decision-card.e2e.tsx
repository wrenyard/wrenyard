// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// L3 half of inbox-decision-card.spec.tsx: these tests start real child processes (sh, ps). The in-process cases stay in
// inbox-decision-card.spec.tsx. docs/development.md describes the test tiers.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { beforeEach, describe, expect, it, vi } from 'vitest';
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

  // Decision-first inbox spec §5.2 and §6.3.
  it('sends a pasted screenshot with an image-only instruction', async ({ onTestFinished }) => {
    const { key, card } = await mount(onTestFinished);
    const bytes = await renderTerminalPng(['Canvas preview']);
    const image = new File([new Uint8Array(bytes)], 'preview.png', { type: 'image/png' });
    const clipboardData = new DataTransfer();
    clipboardData.items.add(image);
    const input = card.querySelector('input[aria-label="给单据 Bot 发指令"]')!;
    await act(() => input.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData })));
    expect(card.querySelector('[aria-label="待上传图片"]')?.textContent).toContain(image.name);
    const id = createHash('sha256').update(bytes).digest('hex');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      await expect.poll(async () => (await api.ticket.chat.list({ key })).messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ authorKind: 'user', attachments: [id] }),
        expect.objectContaining({ authorKind: 'bot', text: 'The preview fits.' }),
      ]));
    });
  });
});
