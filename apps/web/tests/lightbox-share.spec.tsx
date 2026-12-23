// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const toast = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/lib/notify', () => ({ toast }));
vi.mock('../src/renderer/lib/web-bridge', () => ({ createWebBridge: vi.fn() }));
vi.mock('../src/renderer/lib/web-transport', () => ({ apiFetch: vi.fn() }));
vi.mock('../src/renderer/lib/node-transport', () => ({ transport: {} }));

import { LightboxHost } from '../src/renderer/components/lightbox';
import { setLightboxState, type LightboxItem } from '../src/renderer/components/lightbox-store';

const video: LightboxItem = { name: 'clip.mp4', src: '/clip', mediaType: 'video' };
const image: LightboxItem = { name: '验收 · 1', src: '/shot', mediaType: 'image' };
const fetchMedia = vi.fn<typeof fetch>();
const share = vi.fn<(data: ShareData) => Promise<void>>();
const canShare = vi.fn<(data: ShareData) => boolean>();
let host: HTMLDivElement;
let root: Root;

const button = () => host.querySelector<HTMLButtonElement>('button[aria-label="分享"]');
const tap = () => act(async () => button()!.click());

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
  fetchMedia.mockReset().mockImplementation(async src =>
    new Response('media', { headers: { 'content-type': src === '/clip' ? 'video/mp4' : 'image/png' } }));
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
    expect(button()!.title).toBe('分享');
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
