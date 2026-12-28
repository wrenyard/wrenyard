// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    PiRuntimeService,
    RpcRouter, TicketRouterService,
    fixedBudget,
    installFakePi,
    normalizeWrenyardServiceConfig,
    registerTicketHandlers
} from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { transport } from '../src/renderer/lib/web-transport';
import { closeSidePanel, getSidePanelState } from '../src/renderer/lib/side-panel';
import { lightboxState, setLightboxState } from '../src/renderer/components/lightbox-store';
import { CreateTicketButton } from '../src/renderer/pages/board/CreateTicketButton';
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
    vi.restoreAllMocks();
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

  it('ATT_3a renders description references and attachment rows, and opens the threaded image at its original URL', async () => {
    const bytes = await image('agents');
    const id = createHash('sha256').update(bytes).digest('hex');
    const { token } = await api.ticket.attachment.upload({ name: 'agents.png', data: bytes.toString('base64') });
    const { key } = await api.ticket.create({ title: 'Inspect the report layout', description: `The screenshot shows the layout.\n\n![Report layout](attachment:${id})`, uploads: [token] });
    await rpc.invoke('ticket.comment', { key, body: 'Compare the report spacing', attachments: [id] });
    await warm(key);
    const html = renderToStaticMarkup(workbench(key));
    expect(html).toContain('alt="Report layout"');
    expect(html).not.toContain('aria-label="单据截图"');
    expect(html).toContain('附件');
    await React.act(() => root.render(workbench(key)));
    await React.act(() => element.querySelector<HTMLButtonElement>('[role="tab"][id$="-discussion"]')!.click());
    const message = element.querySelector('[aria-label="讨论串消息"]')!;
    expect(message.textContent).toContain('Compare the report spacing');
    const imageButton = message.querySelector<HTMLButtonElement>('button[aria-label="放大图片 · agents.png"]')!;
    const url = imageButton.querySelector('img')!.getAttribute('src');
    const originalPath = `/api/evidence/${key}/${id}`;
    expect(url).toBe(`${originalPath}?w=1080`);
    await React.act(() => imageButton.click());
    expect(lightboxState()?.items).toEqual([{ name: 'agents.png', src: url, originalPath }]);
    await React.act(() => element.querySelector<HTMLButtonElement>('[role="tab"][id$="-attachments"]')!.click());
    const attachment = element.querySelector<HTMLButtonElement>('[aria-label="附件文件"] button')!;
    expect(attachment.textContent).toContain('agents.png');
    expect(attachment.querySelector('img')?.getAttribute('src')).toBe(`${originalPath}?w=320`);
    // Source: three-column workbench spec §6.2, attachments open one level deeper.
    setLightboxState(null);
    await React.act(() => attachment.click());
    const target = getSidePanelState();
    expect(target).toMatchObject({ view: 'ticket-file', ticketKey: key, name: 'agents.png', sha256: id, mime: 'image/png' });
    if (target.view !== 'ticket-file') throw new Error('Expected the attachment detail');
    const read = vi.spyOn(api.ticket.file, 'read');
    cache.clear();
    await React.act(() => root.render(<QueryClientProvider client={cache}>{renderPanelContent(target, api)}</QueryClientProvider>));
    expect(element.querySelector('img[alt="agents.png"]')?.getAttribute('src')).toBe(url);
    expect(element.textContent).not.toContain('正在读取附件');
    expect(read).not.toHaveBeenCalled();
  });

  it('uses cached video metadata for an older panel and reads text or unresolved files by ID', async () => {
    const key = 'TEST-1';
    const sha256 = 'b'.repeat(64);
    const video = { id: 'clip', mime: 'video/mp4', sha256 };
    cache.setQueryData(['workspace', generation, 'ticket', key], { files: [video] });
    const read = vi.spyOn(api.ticket.file, 'read').mockResolvedValue({ kind: 'upload', id: 'notes', name: 'notes', mime: 'text/plain', text: 'Notes' });
    const open = (fileId: string, mime?: string) => React.act(() => root.render(<QueryClientProvider client={cache}>
      {renderPanelContent({ view: 'ticket-file', ticketKey: key, generation, fileId, name: fileId, mime, sha256: mime && sha256 }, api)}
    </QueryClientProvider>));
    await open(video.id);
    expect(element.querySelector('video')?.getAttribute('src')).toBe(`/api/evidence/${key}/${sha256}`);
    expect(read).not.toHaveBeenCalled();
    await open('notes', 'text/plain');
    await open('unresolved');
    expect(read.mock.calls).toEqual([[{ key, id: 'notes' }], [{ key, id: 'unresolved' }]]);
  });

  it('warms only one row of images before opening the tabs and shares pending and completed downloads', async () => {
    const { key } = await api.ticket.create({ title: 'Inspect evidence' });
    await warm(key);
    const path = ['workspace', generation, 'ticket', key];
    const ticket = cache.getQueryData<WorkspaceResult<'ticket.get'>>(path)!;
    const digests = ['a', 'b', 'c', 'd', 'e'].map(letter => letter.repeat(64));
    const files = digests.slice(1).map((sha256, index) => ({
      kind: 'upload', id: String(index), name: `upload-${index}`, uri: `ticket://attachments/${key}/${index}`, mime: 'image/png', sha256,
    }));
    const shot = { kind: 'screenshot', sha256: digests[0], uri: `state://evidence/${key}/shot.png` };
    const video = { kind: 'video', sha256: 'f'.repeat(64), uri: `state://evidence/${key}/clip.mp4` };
    const artifacts = [video, shot, shot];
    cache.setQueryData(path, { ...ticket, files, meta: { acceptance_evidence: artifacts } });
    cache.setQueryData(['workspace', generation, 'ticket-evidence-record', key], { attachments: files, artifacts });
    const route = vi.spyOn(transport, 'mediaTarget').mockReturnValue({ offline: true });
    const pending = Promise.withResolvers<Response>();
    const fetch = vi.spyOn(transport, 'fetch').mockImplementation(async () => new Response('image')).mockReturnValueOnce(pending.promise);
    await React.act(() => root.render(workbench(key)));
    expect(fetch).not.toHaveBeenCalled();
    await React.act(() => root.render(null));
    route.mockReturnValue({ target: { name: 'remote', base: 'https://node.example.org', route: 'direct', token: '' } });
    await React.act(() => root.render(workbench(key)));
    const paths = () => fetch.mock.calls.map(([url]) => url);
    const urls = digests.map(digest => `/api/evidence/${key}/${digest}?w=320`);
    expect(paths()).toEqual(urls.slice(0, 4));
    expect(fetch.mock.calls).toHaveLength(4);
    await React.act(async () => element.querySelector<HTMLButtonElement>('[id$="-verification"]')!.click());
    await React.act(async () => pending.resolve(new Response('image')));
    expect(element.querySelector('img[alt="shot.png"]')?.getAttribute('src')).toMatch(/^blob:/);
    await React.act(async () => element.querySelector<HTMLButtonElement>('[id$="-attachments"]')!.click());
    expect(paths()).toEqual([...urls.slice(0, 4), urls[4]]);
    expect(paths()).not.toContain(`/api/evidence/${key}/${video.sha256}`);
  });

  it('opens an interactive HTML sandbox, resizes its viewport and shows the unmodified source', async () => {
    const text = '<!doctype html><button onclick="this.textContent=1">原型</button>';
    const name = 'prototype.htm';
    const { token } = await api.ticket.attachment.upload({ name, data: Buffer.from(text).toString('base64') });
    const { key } = await api.ticket.create({ title: 'Inspect the prototype', uploads: [token] });
    await warm(key);
    await React.act(() => root.render(workbench(key)));
    await React.act(() => element.querySelector<HTMLButtonElement>('[role="tab"][id$="-attachments"]')!.click());
    await React.act(() => element.querySelector<HTMLButtonElement>('[aria-label="附件文件"] button')!.click());
    const target = getSidePanelState();
    if (target.view !== 'ticket-file') throw new Error('Expected the attachment detail');
    const { fileId } = target;
    await cache.fetchQuery({ queryKey: ['workspace', generation, 'ticket', key, 'file', fileId],
      queryFn: () => api.ticket.file.read({ key, id: fileId }) });
    const read = vi.spyOn(api.ticket.file, 'read');
    const actions = document.createElement('div');
    const originalUrl = location.href;
    window.happyDOM.setURL('https://preview.test/');
    const settings = window.happyDOM.settings;
    const shell = await readFile(join(import.meta.dirname, '../web-public/prototype.html'), 'utf8');
    settings.fetch.interceptor = { beforeAsyncRequest: async ({ request, window }) => {
      if (new URL(request.url).pathname !== '/prototype.html') throw new Error(`Unexpected request: ${request.url}`);
      return new window.Response(shell, { headers: { 'Content-Type': 'text/html' } });
    } };
    settings.enableIframePageLoading = true;
    const click = (label: string) => React.act(() => Array.from(element.querySelectorAll('button')).find(button => button.textContent === label)!.click());
    try {
      await React.act(() => root.render(<QueryClientProvider client={cache}>{renderPanelContent(target, api, actions)}</QueryClientProvider>));
      await React.act(async () => window.happyDOM.waitUntilComplete());
      expect(read).toHaveBeenCalledExactlyOnceWith({ key, id: fileId });
      const viewport = element.querySelector('iframe')!;
      const frame = viewport.contentDocument!.querySelector('iframe')!;
      expect(frame.getAttribute('sandbox')).toBe('allow-scripts');
      expect(frame.getAttribute('src')).toBeNull();
      expect(frame.srcdoc.endsWith(text)).toBe(true);
      expect(frame.srcdoc.slice(0, -text.length)).toContain(`http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:`);
      expect(viewport.style.width).toBe('100%');
      await click('手机');
      expect(viewport.style.width).toBe('390px');
      await click('桌面');
      expect(viewport.style.width).toBe('1280px');
      await click('自适应');
      expect(viewport.style.width).toBe('100%');
      await click('源码');
      expect(element.querySelector('iframe')).toBeNull();
      expect(element.querySelector('pre code')?.textContent).toBe(text);
      expect(actions.querySelector('a')).toBeNull();
      expect(element.querySelector('a')).toBeNull();
      const fetch = vi.spyOn(transport, 'fetch').mockResolvedValue(new Response(text, { headers: { 'Content-Type': 'text/html' } }));
      const save = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      await click('下载原文件');
      expect(fetch.mock.calls[0][0]).toBe(`/api/evidence/${key}/${fileId}`);
      expect(save.mock.instances[0]).toMatchObject({ download: name, href: expect.stringMatching(/^blob:/) });
      await click('交互预览');
      await React.act(async () => window.happyDOM.waitUntilComplete());
      expect(element.querySelector('iframe')?.contentDocument?.querySelector('iframe')?.getAttribute('sandbox')).toBe('allow-scripts');
    } finally {
      settings.enableIframePageLoading = false;
      settings.fetch.interceptor = null;
      window.happyDOM.setURL(originalUrl);
      vi.restoreAllMocks();
    }
  });

  function enterWords(field: HTMLTextAreaElement, value: string) {
    return React.act(() => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field, value);
      field.dispatchEvent(new Event('input', { bubbles: true }));
    });
  }

  it.each(['subtask'] as const)('submits the original words for %s with a shortcut outside IME composition', async type => {
    const parent = type === 'subtask' ? (await api.ticket.create({ type: 'task', title: 'Reports' })).key : undefined;
    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketButton api={api} generation={generation} defaultType={type} parent={parent} projects={[]} />
    </QueryClientProvider>));
    await React.act(() => element.querySelector<HTMLButtonElement>('button')!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const field = dialog.querySelector<HTMLTextAreaElement>('textarea[name="human_input"]')!;
    if (parent) expect(dialog.textContent).toContain(`父单 ${parent}`);
    const shortcut = type === 'story' ? { ctrlKey: true } : { metaKey: true };
    const enter = (options: KeyboardEventInit) => field.dispatchEvent(new KeyboardEvent('keydown', {
      key: 'Enter', bubbles: true, cancelable: true, ...options,
    }));
    await enterWords(field, '  ');
    expect(dialog.querySelector<HTMLButtonElement>('button[type="submit"]')?.disabled).toBe(true);
    const human_input = '  Export totals\nKeep **all** columns  ';
    await enterWords(field, human_input);
    expect(enter({})).toBe(true);
    expect(enter({ ...shortcut, isComposing: true })).toBe(true);
    await React.act(async () => {
      expect(enter(shortcut)).toBe(false);
      await expect.poll(() => api.ticket.list({ type: [type] })).toMatchObject([{
        type, title: 'Export totals', status: parent ? 'todo' : 'backlog', parent: parent ?? null, human_input, ac: [],
      }]);
    });
  });

  it('ATT_3b keeps picked, dropped and pasted files separate from the original words', async () => {
    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketButton api={api} generation={generation} defaultType="task" projects={[]} />
    </QueryClientProvider>));
    await React.act(() => element.querySelector<HTMLButtonElement>('button')!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const form = dialog.querySelector('form')!;
    const field = dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
    expect(field.accept.split(',')).toEqual(expect.arrayContaining(['text/html', '.html', '.htm']));
    const picked = await imageFile('agents');
    const dragged = await imageFile('mobile/390x844-light');
    await React.act(() => {
      Object.defineProperty(field, 'files', { value: transfer(picked).files });
      field.dispatchEvent(new Event('change', { bubbles: true }));
    });
    const drop = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(drop, 'dataTransfer', { value: transfer(dragged) });
    await React.act(() => form.dispatchEvent(drop));
    expect(dialog.querySelector('[aria-label="待上传图片"]')?.textContent).toContain(picked.name);
    expect(dialog.querySelector('[aria-label="待上传图片"]')?.textContent).toContain(dragged.name);
    const words = dialog.querySelector<HTMLTextAreaElement>('textarea[name="human_input"]')!;
    const human_input = 'Report spacing with screenshots';
    await enterWords(words, human_input);
    const prototype = new File(['<p>Layout</p>'], 'layout.html', { type: 'text/html' });
    const htmlDrop = new DragEvent('drop', { bubbles: true, cancelable: true });
    Object.defineProperty(htmlDrop, 'dataTransfer', { value: transfer(prototype) });
    await React.act(() => form.dispatchEvent(htmlDrop));
    const pasted = new File(['Spacing notes'], 'notes.txt', { type: 'text/plain' });
    const paste = new ClipboardEvent('paste', { bubbles: true, cancelable: true });
    Object.defineProperty(paste, 'clipboardData', { value: transfer(pasted) });
    await React.act(() => words.dispatchEvent(paste));
    expect(dialog.textContent).not.toContain('插入描述');
    expect(words.value).toBe(human_input);
    await React.act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await expect.poll(() => api.ticket.list({})).toMatchObject([{ title: human_input, human_input,
        attachments: [{ name: picked.name }, { name: dragged.name }, { name: prototype.name, mime: 'text/html' }, { name: pasted.name }] }]);
    });
    const [{ key }] = await api.ticket.list({});
    expect((await api.ticket.get({ key })).description).toBe('');
  });
});
