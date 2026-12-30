// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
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
import { canShareMedia } from '../src/renderer/lib/share-media';
import { EvidenceGallery } from '../src/renderer/pages/tickets/EvidenceGallery';
import { InlineTicketMedia } from '../src/renderer/pages/tickets/TicketAttachmentMedia';
import { TicketFilePreview } from '../src/renderer/pages/tickets/TicketFilePreview';
import type { WorkspaceBridge } from '../src/workspace-bridge';

const MOBILE_IOS_UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';
const DESKTOP_WINDOWS_EDGE_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0';
const DESKTOP_MAC_SAFARI_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
const DESKTOP_LINUX_UA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MOBILE_ANDROID_UA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';

const video: LightboxItem = { name: 'clip.mp4', src: '/clip', localUrl: '/clip', mediaType: 'video' };
const image: LightboxItem = { name: '验收 · 1', src: '/shot', localUrl: '/shot', mediaType: 'image' };
const digest = 'a'.repeat(64);
const evidenceVideoPath = `/api/evidence/DEMO-1/${digest}`;
const evidenceImagePath = `/api/evidence/DEMO-1/${'b'.repeat(64)}`;
const fetchMedia = vi.fn<typeof fetch>();
const share = vi.fn<(data: ShareData) => Promise<void>>();
const canShare = vi.fn<(data: ShareData) => boolean>();
const originalUserAgent = Object.getOwnPropertyDescriptor(navigator, 'userAgent');
const originalMaxTouchPoints = Object.getOwnPropertyDescriptor(navigator, 'maxTouchPoints');
let host: HTMLDivElement;
let root: Root;

const button = () => host.querySelector<HTMLButtonElement>('button[data-media-save-action]');
const tap = () => act(async () => button()!.click());

function setDevice(userAgent: string, options: { maxTouchPoints?: number; mobileData?: boolean } = {}) {
  Object.defineProperty(navigator, 'userAgent', { configurable: true, value: userAgent });
  Object.defineProperty(navigator, 'maxTouchPoints', { configurable: true, value: options.maxTouchPoints ?? 0 });
  if (options.mobileData === undefined) {
    Reflect.deleteProperty(navigator, 'userAgentData');
  } else {
    Object.defineProperty(navigator, 'userAgentData', { configurable: true, value: { mobile: options.mobileData } });
  }
}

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
  setDevice(MOBILE_IOS_UA, { maxTouchPoints: 5 });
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
  Reflect.deleteProperty(navigator, 'userAgentData');
  if (originalUserAgent) Object.defineProperty(navigator, 'userAgent', originalUserAgent);
  else Reflect.deleteProperty(navigator, 'userAgent');
  if (originalMaxTouchPoints) Object.defineProperty(navigator, 'maxTouchPoints', originalMaxTouchPoints);
  else Reflect.deleteProperty(navigator, 'maxTouchPoints');
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each([
  ['Windows Edge with touch screen', DESKTOP_WINDOWS_EDGE_UA, 10, false],
  ['macOS Safari', DESKTOP_MAC_SAFARI_UA, 0, false],
  ['Linux Chrome', DESKTOP_LINUX_UA, 0, false],
])('forces direct download instead of navigator.share on desktop %s even when navigator.canShare returns true', async (_, ua, maxTouchPoints, mobileData) => {
  vi.useFakeTimers();
  setDevice(ua, { maxTouchPoints, mobileData });
  canShare.mockReturnValue(true);
  expect(canShareMedia('video')).toBe(false);
  expect(canShareMedia('image')).toBe(false);

  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:desktop-download');
  const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);

  await open(video);
  expect(host.querySelector('[role="dialog"] a')).toBeNull();
  const dialogHeaderButtons = host.querySelectorAll('[role="dialog"] > div:first-child button');
  expect(dialogHeaderButtons).toHaveLength(2);
  expect(button()!.getAttribute('aria-label')).toBe('下载');
  expect(button()!.title).toBe('下载');
  expect(button()!.dataset.mediaSaveAction).toBe('download');
  expect(button()!.nextElementSibling?.getAttribute('aria-label')).toBe('关闭');
  expect(host.querySelector('video')!.getAttribute('controlslist')).toBeNull();

  await tap();
  expect(share).not.toHaveBeenCalled();
  expect(download).toHaveBeenCalledOnce();
  expect(download.mock.contexts[0]).toMatchObject({ href: 'blob:desktop-download', download: 'clip.mp4' });
  expect(toast).not.toHaveBeenCalled();
  vi.runAllTimers();
  expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:desktop-download');
});

it.each([
  ['iPhone Safari', MOBILE_IOS_UA, 5],
  ['Android Chrome', MOBILE_ANDROID_UA, 5],
  ['iPadOS Safari reporting Macintosh UA', DESKTOP_MAC_SAFARI_UA, 5],
])('enables native file share on mobile touch device %s when supported', (_, ua, maxTouchPoints) => {
  setDevice(ua, { maxTouchPoints });
  canShare.mockReturnValue(true);
  expect(canShareMedia('video')).toBe(true);
  expect(canShareMedia('image')).toBe(true);
});

it.each([[video, 'clip.mp4', 'video/mp4'], [image, '验收 · 1.png', 'image/png']])(
  'shares the original of %o as a typed file from the button before close on mobile without an external link', async (item, name, type) => {
    await open(item);
    expect(host.querySelector('[role="dialog"] a')).toBeNull();
    const dialogHeaderButtons = host.querySelectorAll('[role="dialog"] > div:first-child button');
    expect(dialogHeaderButtons).toHaveLength(2);
    expect(button()!.getAttribute('aria-label')).toBe('分享');
    expect(button()!.title).toBe('分享');
    expect(button()!.dataset.mediaSaveAction).toBe('share');
    expect(button()!.nextElementSibling?.getAttribute('aria-label')).toBe('关闭');
    if (item.mediaType === 'video') {
      expect(host.querySelector('video')!.getAttribute('controlslist')).toBeNull();
    }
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
  expect(media.getAttribute('controlslist')).toBeNull();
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
  expect(media.getAttribute('controlslist')).toBeNull();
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
  'falls back to download on mobile %s', async (_, support) => {
    vi.useFakeTimers();
    Object.assign(navigator, { canShare: support });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:shared');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
    await open(video);
    expect(button()!.getAttribute('aria-label')).toBe('下载');
    expect(button()!.title).toBe('下载');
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

it('keeps a share button on mobile video cards and omits external footer buttons on desktop cards in EvidenceGallery', async () => {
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

  // Image cards do not render footer save/share buttons; mobile video cards with native share keep 1 share button.
  expect(host.querySelectorAll('figcaption button')).toHaveLength(1);
  const shareVideo = host.querySelector<HTMLButtonElement>('figcaption button[aria-label="分享 · demo.mp4"]')!;
  expect(shareVideo.dataset.mediaSaveAction).toBe('share');
  expect(host.querySelector('figcaption button[aria-label*="shot.png"]')).toBeNull();
  expect(host.querySelector('figcaption button[aria-label*="missing.mp4"]')).toBeNull();

  await act(async () => shareVideo.click());
  expect(host.querySelector('video')).toBeNull();
  expect(apiFetch).toHaveBeenCalledExactlyOnceWith(evidenceVideoPath, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(share).toHaveBeenCalledOnce();
  expect(share.mock.calls[0][0].files![0]).toMatchObject({ name: 'demo.mp4', type: 'video/mp4' });

  // Clicking play mounts an inline <video> with native download enabled (no controlsList="nodownload").
  const poster = host.querySelector<HTMLButtonElement>('button[data-video-poster]')!;
  await act(async () => poster.click());
  expect(host.querySelector('video')!.getAttribute('controlslist')).toBeNull();

  // Mobile without native file share does not show an external footer download button.
  canShare.mockReturnValue(false);
  await act(async () => root.render(
    <LayoutProvider value="compact">
      <EvidenceGallery items={[
        { src: evidenceVideoPath, label: 'demo.mp4', mediaType: 'video', width: 1280, height: 720 },
      ]} />
    </LayoutProvider>,
  ));
  expect(host.querySelectorAll('figcaption button')).toHaveLength(0);

  // Desktop browser omits external footer download buttons on video cards even when navigator.canShare returns true.
  setDevice(DESKTOP_WINDOWS_EDGE_UA, { maxTouchPoints: 0, mobileData: false });
  canShare.mockReturnValue(true);
  await act(async () => root.render(
    <LayoutProvider value="regular">
      <EvidenceGallery items={[
        { src: evidenceVideoPath, label: 'demo.mp4', mediaType: 'video', width: 1280, height: 720 },
        { src: evidenceImagePath, label: 'shot.png', mediaType: 'image', width: 1280, height: 720 },
      ]} />
    </LayoutProvider>,
  ));
  expect(host.querySelectorAll('figcaption button')).toHaveLength(0);
  expect(host.querySelector('video')!.getAttribute('controlslist')).toBeNull();
});

it('renders a single action without external links in TicketAttachmentMedia and downloads text attachments directly in TicketFilePreview', async () => {
  const actionsHost = document.createElement('span');
  host.append(actionsHost);

  // Local video in TicketAttachmentMedia mounts with native download enabled and no LocalMediaLink.
  await act(async () => root.render(
    <LayoutProvider value="compact">
      <InlineTicketMedia source={evidenceVideoPath} label="recording.mp4" video fileActions={actionsHost} />
    </LayoutProvider>,
  ));
  expect(host.querySelector('video')!.getAttribute('controlslist')).toBeNull();
  expect(actionsHost.querySelector('a')).toBeNull();
  expect(actionsHost.querySelectorAll('button')).toHaveLength(1);
  const headerShare = actionsHost.querySelector<HTMLButtonElement>('button[aria-label="分享"]')!;
  expect(headerShare).not.toBeNull();
  expect(headerShare.dataset.mediaSaveAction).toBe('share');

  await act(async () => headerShare.click());
  expect(apiFetch).toHaveBeenCalledExactlyOnceWith(evidenceVideoPath, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(share).toHaveBeenCalledOnce();
  expect(share.mock.calls[0][0].files![0]).toMatchObject({ name: 'recording.mp4', type: 'video/mp4' });

  // Desktop browser with navigator.canShare === true renders direct download in TicketAttachmentMedia.
  setDevice(DESKTOP_WINDOWS_EDGE_UA, { maxTouchPoints: 0, mobileData: false });
  canShare.mockReturnValue(true);
  share.mockClear();
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:attachment-image');
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => undefined);
  await act(async () => root.render(
    <LayoutProvider value="regular">
      <InlineTicketMedia source={evidenceImagePath} label="diagram.png" fileActions={actionsHost} />
    </LayoutProvider>,
  ));
  expect(actionsHost.querySelector('a')).toBeNull();
  expect(actionsHost.querySelectorAll('button')).toHaveLength(1);
  const headerDownload = actionsHost.querySelector<HTMLButtonElement>('button[aria-label="下载"]')!;
  expect(headerDownload).not.toBeNull();
  expect(headerDownload.dataset.mediaSaveAction).toBe('download');

  await act(async () => headerDownload.click());
  expect(share).not.toHaveBeenCalled();
  expect(apiFetch).toHaveBeenLastCalledWith(evidenceImagePath, expect.objectContaining({ signal: expect.any(AbortSignal) }));
  expect(download.mock.contexts[0]).toMatchObject({ href: 'blob:attachment-image', download: 'diagram.png' });

  // Uploaded text attachment preview replaces LocalMediaLink with a direct download button.
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const textDigest = 'c'.repeat(64);
  const api = {
    ticket: {
      file: {
        read: vi.fn(async () => ({ kind: 'upload', id: textDigest, name: 'notes.md', mime: 'text/markdown', text: '# Notes' })),
      },
    },
  } as unknown as WorkspaceBridge;
  apiFetch.mockResolvedValueOnce(new Response('# Notes', { headers: { 'content-type': 'text/markdown' } }));
  await act(async () => root.render(
    <QueryClientProvider client={cache}>
      <LayoutProvider value="regular">
        <TicketFilePreview api={api} generation={1} ticketKey="DEMO-1" fileId={textDigest} name="notes.md" fileActions={actionsHost} />
      </LayoutProvider>
    </QueryClientProvider>,
  ));
  await act(async () => vi.waitFor(() => expect(actionsHost.querySelector('button[aria-label="下载"]')).not.toBeNull()));
  expect(actionsHost.querySelector('a')).toBeNull();
  expect(actionsHost.querySelectorAll('button')).toHaveLength(1);
  await act(async () => actionsHost.querySelector<HTMLButtonElement>('button[aria-label="下载"]')!.click());
  await act(async () => vi.waitFor(() => expect(apiFetch).toHaveBeenLastCalledWith(`/api/evidence/DEMO-1/${textDigest}`)));
  expect(download.mock.contexts.at(-1)).toMatchObject({ download: 'notes.md' });
  cache.clear();
});

it('preserves local Electron session actions in the lightbox header when item.media is provided', async () => {
  setDevice(DESKTOP_MAC_SAFARI_UA, { maxTouchPoints: 0 });
  await act(async () => setLightboxState({
    items: [{ name: 'local.png', src: '/local.png', media: { sessionId: 's1', path: '/tmp/local.png' } }],
    index: 0,
    trigger: host,
  }));
  const labels = Array.from(host.querySelectorAll('[role="dialog"] > div:first-child button')).map(el => el.getAttribute('aria-label'));
  expect(labels).toContain('复制图片');
  expect(labels).toContain('用默认应用打开');
  expect(labels.some(label => label === '在访达中显示' || label === '在文件管理器中显示')).toBe(true);
  expect(labels).toContain('关闭');
});
