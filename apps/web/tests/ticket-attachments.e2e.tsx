// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// L3 half of ticket-attachments.spec.tsx: these tests start real child processes (sh, ps, ffmpeg). The in-process cases stay in
// ticket-attachments.spec.tsx. docs/development.md describes the test tiers.
import { createHash } from 'node:crypto';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    PiRuntimeService,
    RpcRouter,
    TicketBoard,
    TicketRouterService,
    fixedBudget,
    installFakePi,
    normalizeWrenyardServiceConfig,
    registerTicketHandlers,
    reviewClipPath,
    reviewIntentHash,
    verifyAcceptanceArtifact,
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { setLightboxState } from '../src/renderer/components/lightbox-store';
import { TicketWorkbench } from '../src/renderer/pages/tickets/TicketWorkbench';

// Source: Decision-first ticket spec, ATT_3a and ATT_3b.
describe('Ticket screenshots in the workbench', () => {
  let dir: string;
  let element: HTMLElement;
  let root: Root;
  let runtime: PiRuntimeService;
  let service: TicketRouterService;
  let cache: QueryClient;
  let rpc: RpcRouter;
  const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
  const generation = 1;
  const workbench = (key: string) => <QueryClientProvider client={cache}><TicketWorkbench api={api} generation={generation} ticketKey={key} /></QueryClientProvider>;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ticket-attachments-ui-'));
    vi.stubEnv('WRENYARD_STATE_HOME', dir);
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: dir }, models: { default: { model: 'ok/fixture', reasoningEffort: 'low' } } }, { configDir: dir });
    runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => installFakePi(dir) });
    service = new TicketRouterService(dir, readConfig, await fixedBudget(), runtime);
    rpc = new RpcRouter();
    registerTicketHandlers(rpc, service, runtime, readConfig);
    cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    element = document.body.appendChild(document.createElement('div'));
    root = createRoot(element);
  });

  afterEach(async () => {
    await React.act(() => root.unmount());
    element.remove();
    setLightboxState(null);
    closeSidePanel();
    cache.clear();
    await service.stop();
    await runtime.shutdown();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.useRealTimers();
    await rm(dir, { recursive: true, force: true });
  });

  async function warm(key: string) {
    const path = ['workspace', generation, 'ticket', key];
    await cache.fetchQuery({ queryKey: path, queryFn: () => api.ticket.get({ key }) });
    await cache.fetchQuery({ queryKey: [...path, 'chat'], queryFn: () => api.ticket.chat.list({ key }) });
    await cache.fetchQuery({ queryKey: [...path, 'sessions'], queryFn: () => api.ticket.session.list({ key }) });
  }

  const image = (name: string) => readFile(join(import.meta.dirname, '../../../docs/images', `${name}.png`));
  async function imageFile(name: string) {
    return new File([new Uint8Array(await image(name))], `${basename(name)}.png`, { type: 'image/png' });
  }
  function transfer(file: File) {
    const data = new DataTransfer();
    data.items.add(file);
    return data;
  }

  it('ATT_3a displays verified bot screenshots and playable video in the review thread', async () => {
    const { key } = await api.ticket.create({ project: 'report', title: 'Review the report layout' });
    const todoId = '1234abcd';
    const folder = join(dir, 'evidence', key, todoId);
    const screenshot = join(folder, 'review.png');
    const video = join(folder, 'review.webm');
    await mkdir(folder, { recursive: true });
    await writeFile(screenshot, await image('agents'));
    await copyFile(reviewClipPath(), video);
    const artifacts = await Promise.all([screenshot, video].map(async path => ({ uri: `state://evidence/${key}/${todoId}/${path.split(/[/\\]/).at(-1)}`,
      ...await verifyAcceptanceArtifact(path, folder) })));
    const commit = 'a'.repeat(40);
    TicketBoard.run(dir, false, board => {
      board.claim(key, { todo_id: todoId, worktree_id: todoId, branch: 'report' });
      const candidate = board.handoff(key, commit);
      board.recordReview(key, commit, reviewIntentHash(candidate), { whatChanged: 'Updated the layout', whatVerified: 'Checked the recording',
        decisionNeeded: true, reason: 'Confirm the whole layout is visible' }, artifacts);
    });
    await warm(key);
    await React.act(() => root.render(workbench(key)));
    await React.act(() => element.querySelector<HTMLButtonElement>('[role="tab"][id$="-discussion"]')!.click());
    const thread = element.querySelector('[aria-label="讨论串消息"]')!;
    expect(thread.textContent).toContain('验收报告');
    expect(thread.textContent).toContain('2 个附件');
    // The report's screenshots and recording open in the evidence gallery from the thread card.
    await React.act(() => thread.querySelector<HTMLElement>('[data-card-kind="evidence"] button')!.click());
    expect(getSidePanelState()).toMatchObject({ view: 'evidence' });
    const target = getSidePanelState();
    if (target.view !== 'evidence') throw new Error('Expected the evidence card');
    const panel = document.body.appendChild(document.createElement('div'));
    const gallery = createRoot(panel);
    try {
      await React.act(() => gallery.render(<QueryClientProvider client={cache}>{renderPanelContent({ ...target, generation }, api, null)}</QueryClientProvider>));
      await React.act(async () => vi.waitFor(() => expect(panel.querySelector('img[alt="review.png"]')?.getAttribute('src')).toBe(`/api/evidence/${key}/${artifacts[0].sha256}?w=1080`)));
      expect(panel.querySelector('video')).toBeNull();
      const poster = panel.querySelector<HTMLButtonElement>('button[aria-label="播放视频 · review.webm"]')!;
      expect(poster).toBeTruthy();
      await React.act(() => poster.click());
      const player = panel.querySelector('video[controls]')!;
      expect(player.getAttribute('src')).toBe(`/api/evidence/${key}/${artifacts[1].sha256}`);
      expect(player.getAttribute('aria-label')).toBe('review.webm');
      await React.act(() => player.dispatchEvent(new Event('error')));
      expect(panel.textContent).toContain('无法加载预览');
    } finally { await React.act(() => gallery.unmount()); panel.remove(); }
  });

  it('ATT_3b uploads a pasted image when sending an image-only ticket instruction', async () => {
    const { key } = await api.ticket.create({ title: 'Ask about the report layout' });
    await warm(key);
    await React.act(() => root.render(workbench(key)));
    const field = element.querySelector<HTMLTextAreaElement>('textarea[aria-label="发送给单据助手"]')!;
    const file = await imageFile('mobile/390x844-light');
    const id = createHash('sha256').update(await image('mobile/390x844-light')).digest('hex');
    await React.act(() => field.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer(file) })));
    expect(element.querySelector('[aria-label="待上传图片"]')?.textContent).toContain(file.name);
    const send = element.querySelector<HTMLButtonElement>('button[aria-label="发送"]')!;
    expect(send.disabled).toBe(false);
    await React.act(async () => {
      field.form!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await expect.poll(() => cache.getQueryData(['workspace', generation, 'ticket', key])).toMatchObject({ attachments: [{ id, name: file.name, bytes: file.size }] });
      await expect.poll(() => cache.getQueryData<{ messages: unknown[] }>(['workspace', generation, 'ticket', key, 'chat'])?.messages).toEqual(expect.arrayContaining([expect.objectContaining({ authorKind: 'user', attachments: [id] })]));
    });
    expect(element.querySelector('[aria-label="讨论串消息"] img')?.getAttribute('alt')).toBe(file.name);
  });
});
