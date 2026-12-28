// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const { toast, apiFetch, mediaTarget, resolveMedia } = vi.hoisted(() => ({
  toast: vi.fn(),
  apiFetch: vi.fn<(path: string, init?: RequestInit) => Promise<Response>>(),
  mediaTarget: vi.fn(() => ({ target: { name: 'local', base: window.location.origin, route: 'local', token: '' } })),
  resolveMedia: vi.fn(async () => ({ name: 'local', base: window.location.origin, route: 'local', token: '' })),
}));
vi.mock('../src/renderer/lib/notify', () => ({ toast }));
vi.mock('../src/renderer/lib/web-bridge', () => ({ createWebBridge: vi.fn() }));
vi.mock('../src/renderer/lib/web-transport', () => ({ apiFetch }));
vi.mock('../src/renderer/lib/node-transport', () => ({
  transport: {
    mediaTarget,
    resolveMedia,
    workspaceGeneration: () => 1,
    subscribe: () => () => {},
  },
}));

import { LightboxHost } from '../src/renderer/components/lightbox';
import { setLightboxState, type LightboxItem } from '../src/renderer/components/lightbox-store';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { EvidenceGallery } from '../src/renderer/pages/tickets/EvidenceGallery';
import { InlineTicketMedia } from '../src/renderer/pages/tickets/TicketAttachmentMedia';

const video: LightboxItem = { name: 'clip.mp4', src: '/clip', mediaType: 'video' };
const image: LightboxItem = { name: '验收 · 1', src: '/shot', mediaType: 'image' };
const digest = 'a'.repeat(64);
const evidenceVideoPath = `/api/evidence/DEMO-1/${digest}`;
const evidenceImagePath = `/api/evidence/DEMO-1/${'b'.repeat(64)}`;
const fetchMedia = vi.fn<typeof fetch>();
const share = vi.fn<(data: ShareData) => Promise<void>>();
const canShare = vi.fn<(data: ShareData) => boolean>();
let host: HTMLDivElement;
let root: Root;

const button = () => host.querySelector<HTMLButtonElement>('button[data-media-save-action]');
const tap = () => act(async () => button()!.click());

function reactProps(element: Element): Record<string, unknown> {
  const key = Object.keys(element).find(name => name.startsWith('__reactProps$'));
  return key ? (element as unknown as Record<string, Record<string, unknown>>)[key] ?? {} : {};
}

async function open(item: LightboxItem) {
  await act(async () => setLightboxState({ items: [item], index: 0, trigger: host }));
  expect(button()).toBeNull();
  const media = host.querySelector(item.mediaType === 'video' ? 'video' : '[role="dialog"] img')!;
  await act(async () => media.dispatchEvent(new Event(item.mediaType === 'video' ? 'loadedmetadata' : 'load')));
}

beforeEach(async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', fetchMedia);
  Object.assign(navigator, { share, canShare });
  toast.mockReset();
  share.mockReset().mockResolvedValue();
  canShare.mockReset().mockReturnValue(true);
  mediaTarget.mockReset().mockReturnValue({ target: { name: 'local', base: window.location.origin, route: 'local', token: '' } });
  resolveMedia.mockReset().mockResolvedValue({ name: 'local', base: window.location.origin, route: 'local', token: '' });
  fetchMedia.mockReset().mockImplementation(async src =>
    new Response('media', { headers: { 'content-type': src === '/clip' ? 'video/mp4' : 'image/png' } }));
  apiFetch.mockReset().mockImplementation(async path =>
    new Response('verified-media', { headers: { 'content-type': path === evidenceVideoPath ? 'video/mp4' : 'image/png' } }));
  host = document.body.appendChild(document.createElement('div'));
  root = createRoot(host);
  await act(async () => root.render(<LightboxHost />));
});
afterEach(async () => {
  await act(async () => { setLightboxState(null); root.unmount(); });
  host.remove();
  Reflect.deleteProperty(navigator, 'share');
  Reflect.deleteProperty(navigator, 'canShare');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([[video, 'clip.mp4', 'video/mp4'], [image, '验收 · 1.png', 'image/png']])(
  'shares the original of %o as a typed file from the button before close', async (item, name, type) => {
    await open(item);
    expect(button()!.getAttribute('aria-label')).toBe('分享');
    expect(button()!.title).toBe('分享');
    expect(button()!.dataset.mediaSaveAction).toBe('share');
    expect(button()!.nextElementSibling?.getAttribute('aria-label')).toBe('关闭');
    await tap();
    expect(fetchMedia.mock.calls[0][0]).toBe(item.src);
    const { files, title } = share.mock.calls[0][0];
    expect(title).toBe(item.name);
    expect(files).toHaveLength(1);
    expect(files![0]).toMatchObject({ name, type });
    expect(await files![0].text()).toBe('media');
    expect(toast).not.toHaveBeenCalled();
  });

it('binds onLoadedMetadata directly on the lightbox video element rather than its parent container', async () => {
  await act(async () => setLightboxState({ items: [video], index: 0, trigger: host }));
  const media = host.querySelector('video')!;
  const container = media.parentElement!;
  expect(typeof reactProps(media).onLoadedMetadata).toBe('function');
  expect(reactProps(container).onLoadedMetadata).toBeUndefined();
  expect(button()).toBeNull();
  await act(async () => media.dispatchEvent(new Event('loadedmetadata', { bubbles: false })));
  expect(button()).not.toBeNull();
});

it('fetches authenticated verified video originals through apiFetch from the lightbox', async () => {
  mediaTarget.mockReturnValue({ target: { name: 'remote', base: 'https://remote.example.org', route: 'direct', token: '' } });
  resolveMedia.mockResolvedValue({ name: 'remote', base: 'https://remote.example.org', route: 'direct', token: '' });
  await act(async () => setLightboxState({
    items: [{ name: 'capture.mp4', src: evidenceVideoPath, originalPath: evidenceVideoPath, mediaType: 'video' }],
    index: 0,
    trigger: host,
  }));
  const media = host.querySelector('video')!;
  expect(media.getAttribute('src')).toBe(`https://remote.example.org${evidenceVideoPath}`);
  await act(async () => media.dispatchEvent(new Event('loadedmetadata', { bubbles: false })));
  await tap();
  expect(apiFetch).toHaveBeenCalledOnce();
  expect(apiFetch.mock.calls[0][0]).toBe(evidenceVideoPath);
  expect(fetchMedia).not.toHaveBeenCalled();
  expect(share.mock.calls[0][0].files![0]).toMatchObject({ name: 'capture.mp4', type: 'video/mp4' });
});

it('ignores taps while a share is open and stays silent when it is cancelled', async () => {
  const sheet = Promise.withResolvers<void>();
  share.mockReturnValueOnce(sheet.promise);
  await open(video);
  await tap();
  expect(button()!.disabled).toBe(true);
  await tap();
  expect(share).toHaveBeenCalledOnce();
  await act(async () => sheet.reject(new DOMException('cancelled', 'AbortError')));
  expect(button()!.disabled).toBe(false);
  expect(toast).not.toHaveBeenCalled();
});

it.each([['without the Web Share API', undefined], ['that cannot share files', () => false]])(
  'downloads in a browser %s', async (_, support) => {
    vi.useFakeTimers();
    Object.assign(navigator, { canShare: support });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shared');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await open(video);
    expect(button()!.getAttribute('aria-label')).toBe('保存');
    expect(button()!.title).toBe('保存');
    expect(button()!.dataset.mediaSaveAction).toBe('download');
    await tap();
    expect(download.mock.contexts[0]).toMatchObject({ href: 'blob:shared', download: 'clip.mp4' });
    expect(share).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:shared');
  });

it('shares the prepared file on the next tap when the download outlived the first', async () => {
  share.mockRejectedValueOnce(new DOMException('activation expired', 'NotAllowedError'));
  await open(video);
  await tap();
  expect(toast).toHaveBeenCalledExactlyOnceWith('文件已准备好，请再次点击分享');
  await tap();
  expect(share).toHaveBeenCalledTimes(2);
  expect(fetchMedia).toHaveBeenCalledOnce();
});

it('reports a real failure and hides the button when the media cannot load', async () => {
  fetchMedia.mockResolvedValueOnce(new Response(null, { status: 404 }));
  await open(video);
  await tap();
  expect(toast).toHaveBeenCalledExactlyOnceWith('分享失败：读取媒体失败（HTTP 404）', { level: 'error' });
  await act(async () => host.querySelector('video')!.dispatchEvent(new Event('error')));
  expect(button()).toBeNull();
});

it('abandons the share when the lightbox closes during the download', async () => {
  const pending = Promise.withResolvers<Response>();
  fetchMedia.mockReturnValueOnce(pending.promise);
  await open(video);
  await tap();
  await act(async () => setLightboxState(null));
  expect(fetchMedia.mock.calls[0][1]!.signal!.aborted).toBe(true);
  await act(async () => pending.resolve(new Response('media')));
  expect(share).not.toHaveBeenCalled();
  expect(toast).not.toHaveBeenCalled();
});

it('renders save/share and touch-visible fullscreen controls on EvidenceGallery video cards for native share and download fallback', async () => {
  await act(async () => root.render(
    <LayoutProvider value="compact">
      <EvidenceGallery items={[
        { src: evidenceVideoPath, label: 'demo.mp4', mediaType: 'video', width: 1280, height: 720 },
        { src: evidenceImagePath, label: 'shot.png', mediaType: 'image', width: 390, height: 844 },
        { src: undefined, label: 'missing.mp4', mediaType: 'video' },
      ]} />
    </LayoutProvider>,
  ));

  const fullscreen = host.querySelector<HTMLButtonElement>('button[aria-label="放大视频 · demo.mp4"]')!;
  expect(fullscreen).not.toBeNull();
  expect(fullscreen.className).toContain('opacity-100');
  expect(fullscreen.className).not.toContain('opacity-0');

  // Native share on mobile without requiring the video to start playing first.
  const shareVideo = host.querySelector<HTMLButtonElement>('figcaption button[aria-label="分享 · demo.mp4"]')!;
  expect(shareVideo.dataset.mediaSaveAction).toBe('share');
  expect(host.querySelector('figcaption button[aria-label="分享 · shot.png"]')).not.toBeNull();
  expect(host.querySelector('figcaption button[aria-label*="missing.mp4"]')).toBeNull();

  await act(async () => shareVideo.click());
  expect(host.querySelector('video')).toBeNull();
  expect(apiFetch).toHaveBeenCalledExactlyOnceWith(evidenceVideoPath, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(share).toHaveBeenCalledOnce();
  expect(share.mock.calls[0][0].files![0]).toMatchObject({ name: 'demo.mp4', type: 'video/mp4' });

  // Desktop fallback without file sharing triggers direct download.
  canShare.mockReturnValue(false);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:gallery-video');
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  await act(async () => root.render(
    <LayoutProvider value="regular">
      <EvidenceGallery items={[{ src: evidenceVideoPath, label: 'demo.mp4', mediaType: 'video', width: 1280, height: 720 }]} />
    </LayoutProvider>,
  ));
  const saveVideo = host.querySelector<HTMLButtonElement>('figcaption button[aria-label="保存 · demo.mp4"]')!;
  expect(saveVideo.dataset.mediaSaveAction).toBe('download');
  await act(async () => saveVideo.click());
  expect(download.mock.contexts[0]).toMatchObject({ href: 'blob:gallery-video', download: 'demo.mp4' });
});

it('renders a save/share action in TicketAttachmentMedia fileActions for remote video and image attachments', async () => {
  mediaTarget.mockReturnValue({ target: { name: 'remote', base: 'https://remote.example.org', route: 'direct', token: 'secret' } });
  const actionsHost = document.createElement('span');
  host.append(actionsHost);

  // Remote authenticated video still waiting for click-to-play exposes native share in the header immediately.
  await act(async () => root.render(
    <LayoutProvider value="compact">
      <InlineTicketMedia source={evidenceVideoPath} label="recording.mp4" video fileActions={actionsHost} />
    </LayoutProvider>,
  ));
  expect(actionsHost.querySelector('a')).toBeNull();
  const headerShare = actionsHost.querySelector<HTMLButtonElement>('button[aria-label="分享"]')!;
  expect(headerShare).not.toBeNull();
  expect(headerShare.dataset.mediaSaveAction).toBe('share');

  await act(async () => headerShare.click());
  expect(apiFetch).toHaveBeenCalledExactlyOnceWith(evidenceVideoPath, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(share).toHaveBeenCalledOnce();
  expect(share.mock.calls[0][0].files![0]).toMatchObject({ name: 'recording.mp4', type: 'video/mp4' });

  // Download fallback when file sharing is unsupported (e.g. desktop browser on remote image).
  canShare.mockReturnValue(false);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:attachment-image');
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  await act(async () => root.render(
    <LayoutProvider value="regular">
      <InlineTicketMedia source={evidenceImagePath} label="diagram.png" fileActions={actionsHost} />
    </LayoutProvider>,
  ));
  const headerDownload = actionsHost.querySelector<HTMLButtonElement>('button[aria-label="保存"]')!;
  expect(headerDownload).not.toBeNull();
  expect(headerDownload.dataset.mediaSaveAction).toBe('download');

  await act(async () => headerDownload.click());
  expect(apiFetch).toHaveBeenLastCalledWith(evidenceImagePath, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(download.mock.contexts[0]).toMatchObject({ href: 'blob:attachment-image', download: 'diagram.png' });
});
