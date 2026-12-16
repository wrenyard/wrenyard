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
    expect(url).toBe(`/api/evidence/${key}/${id}`);
    await React.act(() => imageButton.click());
    expect(lightboxState()?.items).toEqual([{ name: 'agents.png', src: url }]);
    await React.act(() => element.querySelector<HTMLButtonElement>('[role="tab"][id$="-relations"]')!.click());
    const attachment = element.querySelector<HTMLButtonElement>('[aria-label="附件文件"] button')!;
    expect(attachment.textContent).toContain('agents.png');
    // Source: three-column workbench spec §6.2, attachments open one level deeper.
    setLightboxState(null);
    await React.act(() => attachment.click());
    const target = getSidePanelState();
    expect(target).toMatchObject({ view: 'ticket-file', ticketKey: key, name: 'agents.png' });
    if (target.view !== 'ticket-file') throw new Error('Expected the attachment detail');
    await cache.fetchQuery({ queryKey: ['workspace', generation, 'ticket', key, 'file', target.fileId],
      queryFn: () => api.ticket.file.read({ key, id: target.fileId }) });
    const preview = renderToStaticMarkup(<QueryClientProvider client={cache}>{renderPanelContent(target, api)}</QueryClientProvider>);
    expect(preview).toContain(`src="${url}"`);
    expect(preview).toContain('alt="agents.png"');
  });

  it('ATT_4a submits two completed E2E declarations from the create dialog', async () => {
    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketButton api={api} generation={generation} defaultType="task" projects={[]} />
    </QueryClientProvider>))
    await React.act(() => element.querySelector<HTMLButtonElement>('button')!.click())
    const dialog = document.querySelector('[role="dialog"]')!
    const form = dialog.querySelector('form')!
    const add = [...dialog.querySelectorAll('button')].find(button => button.textContent?.includes('添加 E2E 条目'))!
    await React.act(() => add.click())
    await React.act(() => add.click())
    const titles = dialog.querySelectorAll<HTMLInputElement>('input[name="e2e-title"]')
    const descriptions = dialog.querySelectorAll<HTMLTextAreaElement>('textarea[name="e2e-description"]')
    for (const [index, title] of ['Caption is readable', 'Mobile view is not clipped'].entries()) {
      await React.act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(titles[index], title)
        titles[index].dispatchEvent(new Event('input', { bubbles: true }))
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(descriptions[index], `Description ${index + 1}`)
        descriptions[index].dispatchEvent(new Event('input', { bubbles: true }))
      })
    }
    const title = dialog.querySelector<HTMLInputElement>('input[name="title"]')!
    title.value = 'Declare two visual checks'
    await React.act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await expect.poll(() => api.ticket.list({})).toMatchObject([{ e2e: [
        { title: 'Caption is readable', description: 'Description 1' },
        { title: 'Mobile view is not clipped', description: 'Description 2' },
      ] }])
    })
  })

  it.each(['story', 'epic'] as const)('ATT_4b drops E2E declarations when the create type changes to %s', async type => {
    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketButton api={api} generation={generation} defaultType="task" projects={[]} />
    </QueryClientProvider>))
    await React.act(() => element.querySelector<HTMLButtonElement>('button')!.click())
    const dialog = document.querySelector('[role="dialog"]')!
    const form = dialog.querySelector('form')!
    const add = [...dialog.querySelectorAll('button')].find(button => button.textContent?.includes('添加 E2E 条目'))!
    await React.act(() => add.click())
    const e2eTitle = dialog.querySelector<HTMLInputElement>('input[name="e2e-title"]')!
    await React.act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(e2eTitle, 'Not a planning item')
      e2eTitle.dispatchEvent(new Event('input', { bubbles: true }))
    })
    const select = dialog.querySelector<HTMLSelectElement>('select')!
    await React.act(() => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value')!.set!.call(select, type)
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })
    expect(dialog.textContent).not.toContain('E2E 验收')
    const title = dialog.querySelector<HTMLInputElement>('input[name="title"]')!
    title.value = `Planning ${type}`
    await React.act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await expect.poll(() => api.ticket.list({})).toMatchObject([{ type, e2e: [] }])
    })
  })

  it('ATT_3b creates a ticket with images added through the picker and drag and drop', async () => {
    await React.act(() => root.render(<QueryClientProvider client={cache}>
      <CreateTicketButton api={api} generation={generation} defaultType="task" projects={[]} />
    </QueryClientProvider>));
    await React.act(() => element.querySelector<HTMLButtonElement>('button')!.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    const form = dialog.querySelector('form')!;
    const field = dialog.querySelector<HTMLInputElement>('input[type="file"]')!;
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
    const description = dialog.querySelector<HTMLTextAreaElement>('textarea[name="description"]')!;
    const insert = [...dialog.querySelectorAll('button')].find(button => button.textContent === '插入描述')!;
    await React.act(async () => {
      insert.click();
      await expect.poll(() => description.value).toContain('![agents.png](attachment:');
    });
    const title = dialog.querySelector<HTMLInputElement>('input[name="title"]')!;
    title.value = 'Report spacing with screenshots';
    await React.act(async () => {
      form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      await expect.poll(() => api.ticket.list({})).toMatchObject([{ title: title.value,
        attachments: [{ name: picked.name }, { name: dragged.name }] }]);
    });
    const [{ key, attachments }] = await api.ticket.list({});
    expect((await api.ticket.get({ key })).description).toBe(`![agents.png](attachment:${attachments![0].id})`);
  });
});
