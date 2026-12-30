// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
// Source: adaptive single-line composer task (left plus, right send, no code tool),
// completion criteria 1/2/4. The wrap probe is stubbed because happy-dom has no layout.
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import React from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LayoutProvider, type ShellLayout } from '../src/renderer/lib/layout';
import { ChannelComposer } from '../src/renderer/pages/channels/ChannelComposer';
import { TicketThreadComposer } from '../src/renderer/pages/tickets/TicketThreadComposer';

function channel(upload = async () => ({ token: 'upload-token' }), onSend = async () => {}) {
  return <ChannelComposer label="发送到 #design" members={[{ id: 'designer', name: 'Designer' }]} upload={upload} onSend={onSend} />;
}
function ticket() {
  return <QueryClientProvider client={new QueryClient()}><TicketThreadComposer send={async () => {}} /></QueryClientProvider>;
}

describe('Composer single-line and multi-line layout', () => {
  let container: HTMLElement | undefined;
  let root: Root | undefined;
  afterEach(async () => {
    if (root) await React.act(() => root!.unmount());
    root = undefined;
    container?.remove();
    container = undefined;
    vi.unstubAllGlobals();
  });

  async function mount(node: React.ReactNode, layout: ShellLayout = 'regular') {
    container = document.body.appendChild(document.createElement('div'));
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    root = createRoot(container);
    await React.act(() => root!.render(<LayoutProvider value={layout}>{node}</LayoutProvider>));
    const form = container.querySelector<HTMLFormElement>('form[data-composer]')!;
    const field = () => form.querySelector<HTMLTextAreaElement>('textarea[aria-label]')!;
    async function type(text: string) {
      await React.act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(field(), text);
        field().dispatchEvent(new Event('input', { bubbles: true }));
      });
    }
    async function pick(file: File) {
      const picker = form.querySelector<HTMLInputElement>('input[type="file"]')!;
      const files = new DataTransfer();
      files.items.add(file);
      await React.act(() => {
        picker.files = files.files;
        picker.dispatchEvent(new Event('change', { bubbles: true }));
      });
    }
    return { form, field, type, pick, mode: () => form.dataset.composerMode };
  }

  describe.each(['regular', 'compact'] as const)('in %s layout', layout => {
    it.each([['channel', channel], ['ticket', ticket]] as const)('starts the %s composer with just a plus and an icon-only send button', async (_, render) => {
      const { form, mode, field } = await mount(render(), layout);
      expect(mode()).toBe('compact');
      expect(form.className).toContain('rounded-full');
      expect(field().className).toContain('flex-1');
      expect(field().className).not.toContain('w-full');
      const plus = form.querySelector<HTMLLabelElement>('label')!;
      expect(plus.textContent).toBe('');
      expect(plus.querySelector('svg')?.getAttribute('class')).toContain('lucide-plus');
      expect(plus.className).toContain('rounded-full');
      const send = form.querySelector<HTMLButtonElement>('button[type="submit"]')!;
      expect(send.getAttribute('aria-label')).toBe('发送');
      expect(send.textContent).toBe('');
      expect(send.querySelector('svg')?.getAttribute('class')).toContain('lucide-arrow-up');
      expect(container!.textContent).not.toContain('图片');
      expect(form.querySelector('[aria-label="插入代码"], .lucide-code')).toBeNull();
      expect(container!.textContent).not.toMatch(/Enter 发送|Shift \+ Enter|支持 Markdown/);
      expect(form.querySelectorAll('button')).toHaveLength(1);
    });
  });

  it('expands to a full-width multi-row box for a multi-line draft and returns to one row when emptied', async () => {
    const { form, mode, field, type } = await mount(channel());
    await type('单行草稿');
    expect(mode()).toBe('compact');
    await type('第一行\n第二行');
    expect(mode()).toBe('expanded');
    expect(field().className).toContain('w-full');
    expect(field().className).toContain('order-2');
    expect(form.querySelector('label')!.parentElement!.className).toContain('order-4');
    expect(form.querySelectorAll('button')).toHaveLength(1);
    expect(form.querySelector('button[type="submit"]')!.className).toContain('order-6');
    await type('');
    expect(mode()).toBe('compact');
    expect(field().className).toContain('flex-1');
  });

  it('expands when a draft wraps past the compact row and collapses once it fits again', async () => {
    const { form, mode, type } = await mount(channel());
    let tall = false;
    Object.defineProperty(form.querySelector('[data-composer-probe]'), 'scrollHeight', { configurable: true, get: () => (tall ? 56 : 0) });
    await type('a long draft that still fits one row');
    expect(mode()).toBe('compact');
    tall = true;
    await type('a long draft that now wraps onto a second row');
    expect(mode()).toBe('expanded');
    tall = false;
    await type('short again');
    expect(mode()).toBe('compact');
  });

  it('expands for a pending image, uploads and sends it, and expands again for an error', async () => {
    const upload = vi.fn(async () => ({ token: 'upload-token' }));
    const onSend = vi.fn(async () => {});
    const { form, mode, pick } = await mount(channel(upload, onSend));
    await pick(new File(['png'], 'shot.png', { type: 'image/png' }));
    expect(mode()).toBe('expanded');
    expect(form.querySelector('[aria-label="待发送附件"]')).toBeTruthy();
    await React.act(() => form.querySelector<HTMLButtonElement>('button[aria-label="移除 shot.png"]')!.click());
    expect(mode()).toBe('compact');
    expect(form.querySelector('[aria-label="待发送附件"]')).toBeNull();
    await pick(new File(['png'], 'shot.png', { type: 'image/png' }));
    await React.act(async () => {
      form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      await vi.waitFor(() => expect(onSend).toHaveBeenCalledWith('', ['upload-token']));
    });
    expect(upload).toHaveBeenCalledWith({ name: 'shot.png', data: 'cG5n' });
    await React.act(async () => { await vi.waitFor(() => expect(mode()).toBe('compact')); });
    await pick(new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' }));
    expect(mode()).toBe('expanded');
    expect(form.querySelector('[role="alert"]')?.textContent).toContain('请选择图片、视频、Markdown');
  });

  // Source: Channel and Bot media and file attachments spec, section 3: the plus button takes documents as well as images.
  it('shows a pending document beside an image, uploads both in order, and keeps each inside the channel size limit', async () => {
    const upload = vi.fn(async () => ({ token: 'upload-token' }));
    const onSend = vi.fn(async () => {});
    const { form, pick } = await mount(channel(upload, onSend));
    await pick(new File(['png'], 'shot.png', { type: 'image/png' }));
    await pick(new File(['%PDF-1.7'], 'quarterly-report.pdf', { type: 'application/pdf' }));
    const tray = form.querySelector('[aria-label="待发送附件"]')!;
    expect(tray.querySelectorAll('img')).toHaveLength(1);
    const card = tray.querySelector('li[title="quarterly-report.pdf"]')!;
    expect(card.textContent).toContain('quarterly-report.pdf8 B');
    expect(card.querySelector('.lucide-file-text')).toBeTruthy();
    // A long name ends in an ellipsis inside a card that never grows past the phone row.
    expect(card.className).toContain('max-w-64');
    expect(card.className).toContain('min-w-0');
    expect(card.querySelector('.truncate')).toBeTruthy();
    expect(card.querySelector('button')?.className).toContain('size-11');
    await React.act(() => card.querySelector<HTMLButtonElement>('button[aria-label="移除 quarterly-report.pdf"]')!.click());
    expect(tray.querySelectorAll('li')).toHaveLength(1);
    await pick(new File(['%PDF-1.7'], 'quarterly-report.pdf', { type: 'application/pdf' }));
    await React.act(async () => {
      form.querySelector<HTMLButtonElement>('button[type="submit"]')!.click();
      await vi.waitFor(() => expect(onSend).toHaveBeenCalledWith('', ['upload-token', 'upload-token']));
    });
    expect(upload.mock.calls.map(([file]) => file)).toEqual([
      { name: 'shot.png', data: 'cG5n' }, { name: 'quarterly-report.pdf', data: btoa('%PDF-1.7') },
    ]);
    const alert = () => form.querySelector('[role="alert"]')?.textContent;
    await pick(new File([new Uint8Array(20 * 1024 * 1024 + 1)], 'archive.zip', { type: 'application/zip' }));
    expect(alert()).toContain('单个附件不能超过 20 MB');
    await pick(new File([new Uint8Array(50 * 1024 * 1024 + 1)], 'clip.webm', { type: 'video/webm' }));
    expect(alert()).toContain('单个附件不能超过 50 MB');
    expect(form.querySelector('[aria-label="待发送附件"]')).toBeNull();
  });

  it('keeps Enter sending on the ticket discussion and clears the draft once the reply arrives', async () => {
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    let release!: () => void;
    const send = vi.fn(() => new Promise<void>(resolve => { release = resolve; }));
    const { form, field, mode, type } = await mount(<QueryClientProvider client={client}><TicketThreadComposer send={send} /></QueryClientProvider>);
    await type('请看下 **布局**');
    await React.act(() => field().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })));
    expect(send).toHaveBeenCalledWith('请看下 **布局**', []);
    await React.act(async () => { await vi.waitFor(() => expect(form.previousElementSibling?.textContent).toBe('单据助手 · 正在输入…')); });
    expect(form.querySelector('[role="status"]')).toBeNull();
    expect(mode()).toBe('compact');
    await React.act(async () => { release(); });
    expect(field().value).toBe('');
    client.clear();
  });
});
