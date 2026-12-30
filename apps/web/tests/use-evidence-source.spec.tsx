// @vitest-environment happy-dom
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fetchMedia = vi.hoisted(() => vi.fn<(path: string, options?: RequestInit) => Promise<Response>>());
const resolveMedia = vi.hoisted(() => vi.fn<(path: string) => Promise<{ base: string; route: 'local' | 'lan' | 'direct' | 'mesh'; token: string } | undefined>>());
let generation: number;
let target: { base: string; route: 'local' | 'lan' | 'direct' | 'mesh'; token: string };
vi.mock('../src/renderer/lib/web-bridge', () => ({ createWebBridge: vi.fn() }));
vi.mock('../src/renderer/lib/web-transport', () => ({ apiFetch: fetchMedia }));
vi.mock('../src/renderer/lib/node-transport', () => ({
  transport: {
    mediaTarget: () => ({ target }),
    resolveMedia: (path: string) => resolveMedia(path),
    workspaceGeneration: () => generation,
    subscribe: () => () => {},
  },
}));

let useVerifiedMedia: typeof import('../src/renderer/lib/use-evidence-source').useVerifiedMedia;
let root: Root;
let host: HTMLDivElement;
const evidence = (n: number) => `/api/evidence/TEST-1/${n.toString(16).padStart(64, '0')}`;

function Preview({ path }: { path: string }) {
  const { src, failed } = useVerifiedMedia(path);
  return <span>{failed ? 'failed' : src}</span>;
}

async function render(...paths: string[]) {
  await act(async () => root.render(paths.map((path, index) => <Preview key={index} path={path} />)));
  return Array.from(host.children, child => child.textContent);
}

beforeEach(async () => {
  vi.resetModules();
  ({ useVerifiedMedia } = await import('../src/renderer/lib/use-evidence-source'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  host = document.createElement('div');
  root = createRoot(host);
  generation = 1;
  target = { base: 'https://node.example.org', route: 'direct', token: '' };
  resolveMedia.mockReset().mockImplementation(async () => target);
  fetchMedia.mockReset().mockImplementation(async () => new Response('image'));
  let id = 0;
  vi.spyOn(URL, 'createObjectURL').mockImplementation(() => `blob:${++id}`);
  vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
});
afterEach(async () => {
  await act(() => root.unmount());
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('fetches each preview width separately and requests the original only when the lightbox opens', async () => {
  const { InlineTicketMedia } = await import('../src/renderer/pages/tickets/TicketAttachmentMedia');
  const { LightboxHost } = await import('../src/renderer/components/lightbox');
  const { setLightboxState } = await import('../src/renderer/components/lightbox-store');
  const path = evidence(7);
  document.body.append(host);
  try {
    await act(async () => root.render(<>
      <InlineTicketMedia source={path} label="shot" thumbnail />
      <InlineTicketMedia source={path} label="shot" />
      <LightboxHost />
    </>));
    expect(fetchMedia.mock.calls.map(([url]) => url)).toEqual([`${path}?w=320`, `${path}?w=1080`]);
    expect([...host.querySelectorAll('img')].map(img => img.src)).toEqual(['blob:1', 'blob:2']);
    await act(async () => host.querySelector('button')!.click());
    expect(fetchMedia.mock.calls.map(([url]) => url)).toEqual([`${path}?w=320`, `${path}?w=1080`, path]);
    expect(host.querySelector('[role="dialog"] img')?.getAttribute('src')).toBe('blob:3');
  } finally {
    await act(async () => setLightboxState(null));
    host.remove();
  }
});

it('shares a pending download across previews and reuses its URL after reopening', async () => {
  const path = evidence(1);
  const pending = Promise.withResolvers<Response>();
  fetchMedia.mockReturnValueOnce(pending.promise);
  await render(path, path);
  await render(path);
  await act(async () => pending.resolve(new Response('image')));
  expect(host.textContent).toBe('blob:1');
  await render();
  expect(await render(path, path)).toEqual(['blob:1', 'blob:1']);
  expect(fetchMedia).toHaveBeenCalledExactlyOnceWith(path, { signal: expect.any(AbortSignal) });
  expect(URL.createObjectURL).toHaveBeenCalledOnce();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
});

it('isolates idle and mounted previews by node, credentials and workspace', async () => {
  const path = evidence(1);
  expect(await render(path)).toEqual(['blob:1']);
  await render();
  target.base = 'https://other.example.org';
  expect(await render(path)).toEqual(['blob:2']);
  await render();
  target.token = 'replacement';
  expect(await render(path)).toEqual(['blob:3']);
  generation++;
  expect(await render(path)).toEqual(['blob:4']);
  expect(fetchMedia).toHaveBeenCalledTimes(4);
});

it('keeps a new owner independent of a pending download for the previous owner', async () => {
  const path = evidence(1);
  const pending = Promise.withResolvers<Response>();
  fetchMedia.mockReturnValueOnce(pending.promise);
  const first = <Preview path={path} />;
  await act(async () => root.render(<>{first}</>));
  target.base = 'https://other.example.org';
  await act(async () => root.render(<>{first}<Preview path={path} /></>));
  expect(fetchMedia).toHaveBeenCalledTimes(2);
  expect(fetchMedia.mock.calls[0][1]!.signal!.aborted).toBe(false);
  expect(host.lastElementChild?.textContent).toBe('blob:1');
  await act(async () => pending.resolve(new Response('old')));
  expect(URL.createObjectURL).toHaveBeenCalledOnce();
  await render();
  expect(await render(path)).toEqual(['blob:1']);
});

it('cancels only after the last consumer leaves and permits an immediate retry', async () => {
  const path = evidence(1);
  const pending = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  fetchMedia.mockReturnValueOnce(pending.promise).mockReturnValueOnce(retry.promise);
  await render(path, path);
  const { signal } = fetchMedia.mock.calls[0][1]!;
  await render(path);
  expect(signal!.aborted).toBe(false);
  await render();
  expect(signal!.aborted).toBe(true);
  await render(path);
  expect(fetchMedia).toHaveBeenCalledTimes(2);
  await act(async () => pending.resolve(new Response('cancelled')));
  await render(path, path);
  expect(fetchMedia).toHaveBeenCalledTimes(2);
  await act(async () => retry.resolve(new Response('retry')));
  expect(Array.from(host.children, child => child.textContent)).toEqual(['blob:1', 'blob:1']);
  expect(URL.createObjectURL).toHaveBeenCalledOnce();
});

it('retries failed downloads and does not retain live spec files', async () => {
  const path = `/api/channel-media/design/message/${'b'.repeat(64)}`;
  fetchMedia.mockResolvedValueOnce(new Response(null, { status: 404 }));
  expect(await render(path, path)).toEqual(['failed', 'failed']);
  await render();
  expect(await render(path)).toEqual(['blob:1']);
  const spec = '/api/evidence/TEST-1/spec:12345678';
  expect(await render(spec)).toEqual(['blob:2']);
  expect(await render(spec, spec)).toEqual(['blob:2', 'blob:3']);
  expect(await render(path, spec)).toEqual(['blob:1', 'blob:3']);
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:2');
});

it('evicts the least recently used of 64 idle URLs after a cache hit', async () => {
  await render(...Array.from({ length: 64 }, (_, index) => evidence(index)));
  await render();
  expect(URL.revokeObjectURL).not.toHaveBeenCalled();
  expect(await render(evidence(0))).toEqual(['blob:1']);
  await render(evidence(64));
  await render();
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:2');
  expect(await render(evidence(0), evidence(1))).toEqual(['blob:1', 'blob:66']);
});

it('bounds active blob bytes, idle blob bytes, and concurrent blob fetches without retaining oversized media', async () => {
  function sizedResponse(mib: number) {
    const response = new Response();
    const blob = new Blob();
    vi.spyOn(blob, 'size', 'get').mockReturnValue(mib * 1024 * 1024);
    vi.spyOn(response, 'blob').mockResolvedValue(blob);
    return response;
  }
  // Active byte limit (64 MiB): mounting two 40 MiB active blobs evicts the older active blob immediately.
  fetchMedia.mockImplementation(async () => sizedResponse(40));
  expect(await render(evidence(0), evidence(1))).toEqual(['', 'blob:2']);
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:1');
  // Unmounting moves evidence(1) to idle (40 MiB <= 64 MiB); another 40 MiB blob evicts it from idle.
  await render(evidence(2));
  await render();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:2');
  // Oversized media (> 64 MiB) is never retained in idle after unmount.
  fetchMedia.mockResolvedValueOnce(sizedResponse(70));
  expect(await render(evidence(3))).toEqual(['blob:4']);
  await render();
  expect(URL.revokeObjectURL).toHaveBeenLastCalledWith('blob:4');
});

it('caps concurrent in-flight cross-origin image fetches and drops aborted queued items before hitting the network', async () => {
  const pending: Array<PromiseWithResolvers<Response>> = [];
  fetchMedia.mockImplementation(() => {
    const deferred = Promise.withResolvers<Response>();
    pending.push(deferred);
    return deferred.promise;
  });
  const paths = Array.from({ length: 10 }, (_, index) => evidence(index + 100));
  await render(...paths);
  // Only 6 fetches run concurrently; items 6..9 wait in queue.
  expect(fetchMedia).toHaveBeenCalledTimes(6);
  // Unmounting items 8 and 9 cancels them before they ever reach fetchMedia.
  await render(...paths.slice(0, 8));
  for (let i = 0; i < 6; i++) await act(async () => pending[i]!.resolve(new Response('image')));
  expect(fetchMedia).toHaveBeenCalledTimes(8);
  for (let i = 6; i < 8; i++) await act(async () => pending[i]!.resolve(new Response('image')));
  expect(fetchMedia).toHaveBeenCalledTimes(8);
});

it('defers off-screen cross-origin images via IntersectionObserver and releases active blobs when hidden', async () => {
  const { EvidenceGallery } = await import('../src/renderer/pages/tickets/EvidenceGallery');
  type ObserverRecord = { callback: IntersectionObserverCallback; elements: Set<Element> };
  const observers: ObserverRecord[] = [];
  class MockIntersectionObserver {
    record: ObserverRecord;
    constructor(callback: IntersectionObserverCallback) {
      this.record = { callback, elements: new Set() };
      observers.push(this.record);
    }
    observe(element: Element) { this.record.elements.add(element); }
    unobserve(element: Element) { this.record.elements.delete(element); }
    disconnect() { this.record.elements.clear(); }
    takeRecords() { return []; }
  }
  const trigger = (element: Element, isIntersecting: boolean) => {
    for (const observer of observers) {
      if (observer.elements.has(element)) {
        observer.callback([{ target: element, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver);
      }
    }
  };
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  const shotA = evidence(30);
  const shotB = evidence(31);
  await act(async () => root.render(<EvidenceGallery items={[
    { src: shotA, label: 'shot-a.png', mediaType: 'image' },
    { src: shotB, label: 'shot-b.png', mediaType: 'image' },
  ]} />));
  // Off-screen cross-origin cards make zero network fetches on mount.
  expect(fetchMedia).not.toHaveBeenCalled();
  const cards = host.querySelectorAll('figure[data-evidence-card]');
  expect(cards).toHaveLength(2);
  // Entering viewport fetches only the intersecting card.
  await act(async () => trigger(cards[0]!, true));
  expect(fetchMedia.mock.calls.map(([url]) => url)).toEqual([`${shotA}?w=1080`]);
  // Leaving viewport drops the image from the active DOM without triggering the second card.
  await act(async () => trigger(cards[0]!, false));
  expect(host.querySelector('img[alt="shot-a.png"]')).toBeNull();
  expect(fetchMedia.mock.calls.map(([url]) => url)).toEqual([`${shotA}?w=1080`]);
});

it('keeps InlineTicketMedia and ChannelTimeline images visible when placeholder nodes swap to rendered media under IntersectionObserver', async () => {
  const { InlineTicketMedia } = await import('../src/renderer/pages/tickets/TicketAttachmentMedia');
  const { ChannelTimeline } = await import('../src/renderer/pages/channels/ChannelTimeline');
  type ObserverRecord = { callback: IntersectionObserverCallback; elements: Set<Element> };
  const observers: ObserverRecord[] = [];
  class MockIntersectionObserver {
    record: ObserverRecord;
    constructor(callback: IntersectionObserverCallback) {
      this.record = { callback, elements: new Set() };
      observers.push(this.record);
    }
    observe(element: Element) { this.record.elements.add(element); }
    unobserve(element: Element) { this.record.elements.delete(element); }
    disconnect() { this.record.elements.clear(); }
    takeRecords() { return []; }
  }
  const trigger = (element: Element, isIntersecting: boolean) => {
    for (const observer of observers) {
      if (observer.elements.has(element)) {
        observer.callback([{ target: element, isIntersecting } as IntersectionObserverEntry], {} as IntersectionObserver);
      }
    }
  };
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  const ticketShot = evidence(32);
  const channelDigest = 'c'.repeat(64);
  const channelShot = `/api/channel-media/general/msg-1/${channelDigest}`;

  await act(async () => root.render(<>
    <InlineTicketMedia source={ticketShot} label="attachment.png" thumbnail />
    <ChannelTimeline
      messages={[{
        id: 'msg-1',
        channelId: 'general',
        authorId: 'user',
        authorKind: 'user',
        text: 'Check this screenshot',
        createdAt: '2026-12-27T01:00:00.000Z',
        attachments: [{ sha256: channelDigest, name: 'channel-shot.png', mime: 'image/png', bytes: 1024 }],
      }]}
      members={[]}
      ticketsByKey={new Map()}
      onOpen={() => {}}
      onAction={() => {}}
    />
  </>));

  // Off-screen: neither attachment nor channel image fetches before entering the viewport.
  expect(fetchMedia).not.toHaveBeenCalled();
  expect(host.querySelectorAll('img')).toHaveLength(0);

  // Intersecting the InlineTicketMedia placeholder replaces <span> with <button><img> and must stay visible.
  const ticketPlaceholder = host.querySelector('span')!;
  await act(async () => trigger(ticketPlaceholder, true));
  expect(fetchMedia.mock.calls.map(([url]) => url)).toEqual([`${ticketShot}?w=320`]);
  const ticketButton = host.querySelector<HTMLButtonElement>('button[aria-label="放大图片 · attachment.png"]');
  expect(ticketButton).toBeTruthy();
  expect(ticketButton!.querySelector('img')?.getAttribute('src')).toBe('blob:1');
  // The replacement <button> is now observed, and stays mounted without flashing back to placeholder.
  expect(observers.some(obs => obs.elements.has(ticketButton!))).toBe(true);

  // Intersecting the ChannelImage placeholder replaces <span> with <button><img> and must stay visible.
  const channelPlaceholder = Array.from(host.querySelectorAll('span[role="status"]')).find(el => el.textContent?.includes('正在读取图片'))!;
  await act(async () => trigger(channelPlaceholder, true));
  expect(fetchMedia.mock.calls.map(([url]) => url)).toEqual([`${ticketShot}?w=320`, `${channelShot}?w=320`]);
  const channelButton = host.querySelector<HTMLButtonElement>('button[aria-label="放大图片 · channel-shot.png"]');
  expect(channelButton).toBeTruthy();
  expect(channelButton!.querySelector('img')?.getAttribute('src')).toBe('blob:2');
  expect(observers.some(obs => obs.elements.has(channelButton!))).toBe(true);

  // Leaving viewport on the replacement element still unloads the active image cleanly.
  await act(async () => trigger(channelButton!, false));
  expect(host.querySelector('button[aria-label="放大图片 · channel-shot.png"]')).toBeNull();
  expect(host.querySelector('button[aria-label="放大图片 · attachment.png"] img')?.getAttribute('src')).toBe('blob:1');

  // Re-rendering TicketDescription with a fresh ticket object does not remount InlineTicketMedia or reset visibility.
  const { TicketDescription } = await import('../src/renderer/pages/tickets/TicketAttachmentMedia');
  const descDigest = 'a'.repeat(64);
  const descTicket = {
    key: 'TEST-1',
    description: `Inline preview:\n\n![inline-shot](attachment:${descDigest})`,
    attachments: [{ id: descDigest, sha256: descDigest, name: 'inline-shot.png', path: 'inline-shot.png', mime: 'image/png', bytes: 512 }],
  };
  await act(async () => root.render(<TicketDescription ticket={descTicket} />));
  const descPlaceholder = host.querySelector('span')!;
  await act(async () => trigger(descPlaceholder, true));
  const firstImg = host.querySelector<HTMLImageElement>('img[alt="inline-shot"]');
  expect(firstImg?.getAttribute('src')).toBe('blob:3');
  await act(async () => root.render(<TicketDescription ticket={{ ...descTicket, attachments: [...descTicket.attachments] }} />));
  const secondImg = host.querySelector<HTMLImageElement>('img[alt="inline-shot"]');
  expect(secondImg).toBe(firstImg);
  expect(secondImg?.getAttribute('src')).toBe('blob:3');

  // ChannelVideo clicking play swaps <button data-video-poster> -> <span> -> <video> under IO without snapping back.
  const { clearVideoSlot } = await import('../src/renderer/lib/active-video-slot');
  const videoDigest = 'e'.repeat(64);
  target = { base: 'https://token.example.org', route: 'direct', token: 'secret-token' };
  const origin = 'https://app.example.org';
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  runInNewContext(await readFile(join(import.meta.dirname, '../web-public/sw.js'), 'utf8'), {
    URL, Headers, Response, fetch: vi.fn(),
    self: {
      location: { origin },
      addEventListener: (name: string, fn: (event: Record<string, unknown>) => void) => handlers.set(name, fn),
      clients: { matchAll: () => [] },
      registration: { getNotifications: () => [], showNotification: () => {} },
    },
  });
  Object.defineProperty(navigator, 'serviceWorker', {
    configurable: true,
    value: {
      controller: {
        postMessage: (data: Record<string, unknown>, transfer?: MessagePort[]) => {
          handlers.get('message')!({ origin, data, ports: transfer ?? [] });
        },
      },
    },
  });
  try {
    await act(async () => root.render(<ChannelTimeline
      messages={[{
        id: 'msg-video',
        channelId: 'general',
        authorId: 'user',
        authorKind: 'user',
        text: 'Video demo',
        createdAt: '2026-12-27T01:02:00.000Z',
        attachments: [{ sha256: videoDigest, name: 'demo.mp4', mime: 'video/mp4', bytes: 45_000_000 }],
      }]}
      members={[]}
      ticketsByKey={new Map()}
      onOpen={() => {}}
      onAction={() => {}}
    />));
    const posterBtn = host.querySelector<HTMLButtonElement>('button[aria-label="播放视频 · demo.mp4"]')!;
    await act(async () => trigger(posterBtn, true));
    expect(host.querySelector('video')).toBeNull();
    await act(async () => posterBtn.click());
    const videoEl = host.querySelector('video');
    expect(videoEl).toBeTruthy();
    expect(videoEl!.getAttribute('src')).toMatch(/^\/__wy_media_stream\//);
    expect(observers.some(obs => obs.elements.has(videoEl!))).toBe(true);
  } finally {
    await act(async () => clearVideoSlot());
    Reflect.deleteProperty(navigator, 'serviceWorker');
  }
});

it('streams videos directly across origins after verifyTarget, keeps only one inline player, and blocks unverified URLs', async () => {
  const { EvidenceGallery } = await import('../src/renderer/pages/tickets/EvidenceGallery');
  const { LightboxHost } = await import('../src/renderer/components/lightbox');
  const { setLightboxState } = await import('../src/renderer/components/lightbox-store');
  const { clearVideoSlot } = await import('../src/renderer/lib/active-video-slot');
  const shot = evidence(10);
  const clipA = evidence(11);
  const clipB = evidence(12);
  document.body.append(host);
  try {
    await act(async () => root.render(<>
      <EvidenceGallery items={[
        { src: shot, label: 'shot.png', mediaType: 'image' },
        { src: clipA, label: 'clip-a.mp4', mediaType: 'video' },
        { src: clipB, label: 'clip-b.mp4', mediaType: 'video' },
      ]} />
      <LightboxHost />
    </>));
    // Only the image preview is fetched; neither video downloads or mounts <video>.
    expect(fetchMedia.mock.calls.map(([url]) => url)).toEqual([`${shot}?w=1080`]);
    expect(host.querySelectorAll('video')).toHaveLength(0);

    // Clicking play on clip A verifies the target via resolveMedia and streams directly over HTTPS with zero Blob buffering.
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="播放视频 · clip-a.mp4"]')!.click());
    expect(resolveMedia).toHaveBeenCalledWith(clipA);
    expect(fetchMedia.mock.calls.map(([url]) => url)).toEqual([`${shot}?w=1080`]);
    let inlineVideos = host.querySelectorAll('video');
    expect(inlineVideos).toHaveLength(1);
    expect(inlineVideos[0].getAttribute('src')).toBe(`https://node.example.org${clipA}`);
    expect(inlineVideos[0].getAttribute('crossorigin')).toBe('use-credentials');

    // Clicking play on clip B releases clip A's player so at most one inline video decoder remains active.
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="播放视频 · clip-b.mp4"]')!.click());
    inlineVideos = host.querySelectorAll('video');
    expect(inlineVideos).toHaveLength(1);
    expect(inlineVideos[0].getAttribute('src')).toBe(`https://node.example.org${clipB}`);
    expect(host.querySelector('button[aria-label="播放视频 · clip-a.mp4"]')).toBeTruthy();

    // Workspace verification failure blocks exposing any cross-origin URL to <video>.
    resolveMedia.mockRejectedValueOnce(new Error('设备已切换到其他工作区'));
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="播放视频 · clip-a.mp4"]')!.click());
    expect(host.querySelectorAll('video')).toHaveLength(0);
    expect(host.textContent).toContain('无法加载预览');

    // Opening Lightbox on a loopback cross-origin target uses anonymous CORS with zero Blob buffering.
    target = { base: 'http://127.0.0.1:47821', route: 'local', token: '' };
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="放大视频 · clip-b.mp4"]')!.click());
    const dialogVideo = host.querySelector('[role="dialog"] video')!;
    expect(dialogVideo.getAttribute('src')).toBe(`http://127.0.0.1:47821${clipB}`);
    expect(dialogVideo.getAttribute('crossorigin')).toBe('anonymous');
    expect(fetchMedia.mock.calls.every(([url]) => url === `${shot}?w=1080`)).toBe(true);
  } finally {
    await act(async () => { clearVideoSlot(); setLightboxState(null); });
    host.remove();
  }
});

it('never starts Bearer video SW registration or JS Range downloads on mount even when a Service Worker controller exists', async () => {
  const { needsClickToStream } = await import('../src/renderer/lib/use-evidence-source');
  const { InlineTicketMedia } = await import('../src/renderer/pages/tickets/TicketAttachmentMedia');
  const { ChannelTimeline } = await import('../src/renderer/pages/channels/ChannelTimeline');
  const { clearVideoSlot } = await import('../src/renderer/lib/active-video-slot');
  const clip = evidence(41);
  const channelDigest = 'd'.repeat(64);
  target = { base: 'https://token.example.org', route: 'direct', token: 'secret-token' };

  const postMessage = vi.fn();
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: { postMessage } } });
  try {
    expect(needsClickToStream(clip)).toBe(true);
    expect(needsClickToStream(`/api/channel-media/general/msg-2/${channelDigest}`)).toBe(true);

    await act(async () => root.render(<>
      <InlineTicketMedia source={clip} label="inline.mp4" video />
      <ChannelTimeline
        messages={[{
          id: 'msg-2',
          channelId: 'general',
          authorId: 'user',
          authorKind: 'user',
          text: 'Video clip',
          createdAt: '2026-12-27T01:05:00.000Z',
          attachments: [{ sha256: channelDigest, name: 'channel.mp4', mime: 'video/mp4', bytes: 42_000_000 }],
        }]}
        members={[]}
        ticketsByKey={new Map()}
        onOpen={() => {}}
        onAction={() => {}}
      />
    </>));

    // Even with an active SW controller that never replies (timeout/unsupported), mount does zero SW posts and zero fetches.
    expect(postMessage).not.toHaveBeenCalled();
    expect(fetchMedia).not.toHaveBeenCalled();
    expect(host.querySelectorAll('video')).toHaveLength(0);
    expect(host.querySelector('button[aria-label="播放视频 · inline.mp4"]')).toBeTruthy();
    expect(host.querySelector('button[aria-label="播放视频 · channel.mp4"]')).toBeTruthy();
  } finally {
    await act(async () => clearVideoSlot());
    Reflect.deleteProperty(navigator, 'serviceWorker');
  }
});

it('fails large Bearer videos explicitly without SW even when MediaSource exists, while streaming large videos via SW Range proxy', async () => {
  const { EvidenceGallery } = await import('../src/renderer/pages/tickets/EvidenceGallery');
  const { InlineTicketMedia } = await import('../src/renderer/pages/tickets/TicketAttachmentMedia');
  const { clearVideoSlot } = await import('../src/renderer/lib/active-video-slot');
  const clip = evidence(40);
  target = { base: 'https://token.example.org', route: 'direct', token: 'secret-token' };

  // 1. Without Service Worker, even if MediaSource claims MP4 support: large videos MUST fail explicitly
  // without creating a MediaSource, without buffering the full file, and without making a second request.
  const mediaSourceCtor = vi.fn();
  class FakeMediaSource {
    static isTypeSupported = vi.fn(() => true);
    constructor() { mediaSourceCtor(); }
  }
  vi.stubGlobal('MediaSource', FakeMediaSource);

  await act(async () => root.render(<InlineTicketMedia source={clip} label="large.mp4" video />));
  expect(fetchMedia).not.toHaveBeenCalled();
  expect(host.querySelector('video')).toBeNull();

  const cancelSpy = vi.fn();
  fetchMedia.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(64)); },
    cancel: cancelSpy,
  }), {
    status: 206,
    headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-1048575/52428800' },
  }));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="播放视频 · large.mp4"]')!.click());
  expect(fetchMedia).toHaveBeenCalledTimes(1);
  expect(fetchMedia.mock.calls[0][0]).toBe(clip);
  expect(new Headers(fetchMedia.mock.calls[0][1]?.headers).get('range')).toBe('bytes=0-1048575');
  expect(cancelSpy).toHaveBeenCalledTimes(1);
  expect(mediaSourceCtor).not.toHaveBeenCalled();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(host.querySelector('video')).toBeNull();
  expect(host.textContent).toContain('无法加载预览');

  // Server ignoring Range and streaming > 1 MiB as 200 OK without Content-Length is cancelled after 1 MiB and fails explicitly.
  await act(async () => clearVideoSlot());
  fetchMedia.mockReset();
  const unRangedCancel = vi.fn();
  let chunksPulled = 0;
  fetchMedia.mockResolvedValueOnce(new Response(new ReadableStream({
    pull(controller) {
      chunksPulled++;
      if (chunksPulled <= 3) controller.enqueue(new Uint8Array(600 * 1024));
      else controller.close();
    },
    cancel: unRangedCancel,
  }), {
    status: 200,
    headers: { 'Content-Type': 'video/mp4' },
  }));
  const unrangedClip = evidence(43);
  await act(async () => root.render(<InlineTicketMedia source={unrangedClip} label="unranged.mp4" video />));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="播放视频 · unranged.mp4"]')!.click());
  expect(unRangedCancel).toHaveBeenCalledTimes(1);
  expect(mediaSourceCtor).not.toHaveBeenCalled();
  expect(URL.createObjectURL).not.toHaveBeenCalled();
  expect(host.querySelector('video')).toBeNull();
  expect(host.textContent).toContain('无法加载预览');

  // Small Bearer clip (<= 1 MiB) still plays reliably in one bounded chunk without SW.
  await act(async () => clearVideoSlot());
  fetchMedia.mockReset().mockResolvedValueOnce(new Response(new Uint8Array(1024), {
    status: 206,
    headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-1023/1024' },
  }));
  const smallClip = evidence(42);
  await act(async () => root.render(<InlineTicketMedia source={smallClip} label="small.mp4" video />));
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="播放视频 · small.mp4"]')!.click());
  expect(host.querySelector('video')?.getAttribute('src')).toBe('blob:1');

  // 2. With active Service Worker proxy: registers ephemeral same-origin URL and streams multi-range 206 requests for large videos.
  await act(async () => clearVideoSlot());
  fetchMedia.mockReset();
  const origin = 'https://app.example.org';
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  const upstreamFetch = vi.fn<typeof fetch>().mockImplementation(async (_input, init) => {
    const range = new Headers(init?.headers).get('range');
    if (range === 'bytes=52000000-52428799') {
      return new Response('moov', { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 52000000-52428799/52428800' } });
    }
    return new Response('ftyp', { status: 206, headers: { 'Content-Type': 'video/mp4', 'Content-Range': 'bytes 0-1048575/52428800' } });
  });
  runInNewContext(await readFile(join(import.meta.dirname, '../web-public/sw.js'), 'utf8'), {
    URL, Headers, Response, fetch: upstreamFetch,
    self: {
      location: { origin },
      addEventListener: (name: string, fn: (event: Record<string, unknown>) => void) => handlers.set(name, fn),
      clients: { matchAll: () => [] },
      registration: { getNotifications: () => [], showNotification: () => {} },
    },
  });
  const swController = {
    postMessage: (data: Record<string, unknown>, transfer?: MessagePort[]) => {
      handlers.get('message')!({ origin, data, ports: transfer ?? [] });
    },
  };
  Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: swController } });
  try {
    await act(async () => root.render(<EvidenceGallery items={[{ src: clip, label: 'large.mp4', mediaType: 'video' }]} />));
    expect(host.querySelector('video')).toBeNull();
    await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="播放视频 · large.mp4"]')!.click());
    const video = host.querySelector('video')!;
    expect(video.getAttribute('src')).toMatch(/^\/__wy_media_stream\//);
    expect(fetchMedia).not.toHaveBeenCalled();

    // Browser requests both initial bytes and trailing moov atom via Range requests.
    for (const range of ['bytes=0-1048575', 'bytes=52000000-52428799']) {
      let responded: Promise<Response> | undefined;
      handlers.get('fetch')!({
        request: new Request(`${origin}${video.getAttribute('src')}`, { headers: { Range: range } }),
        respondWith: (res: Promise<Response>) => { responded = res; },
      });
      const proxyRes = await responded!;
      expect(proxyRes.status).toBe(206);
    }
    expect(upstreamFetch).toHaveBeenCalledTimes(2);
    const [upstreamUrl, upstreamInit] = upstreamFetch.mock.calls[0]!;
    expect(upstreamUrl).toBe(`https://token.example.org${clip}`);
    expect(new Headers(upstreamInit?.headers).get('authorization')).toBe('Bearer secret-token');
    expect(new Headers(upstreamInit?.headers).get('range')).toBe('bytes=0-1048575');
    expect(new Headers(upstreamFetch.mock.calls[1]![1]?.headers).get('range')).toBe('bytes=52000000-52428799');
    expect(upstreamInit?.credentials).toBe('include');

    // Unmounting revokes the stream registration from SW memory.
    const registeredSrc = video.getAttribute('src')!;
    await act(async () => root.render(null));
    let revokedRes: Promise<Response> | Response | undefined;
    handlers.get('fetch')!({
      request: new Request(`${origin}${registeredSrc}`, { headers: { Range: 'bytes=0-1023' } }),
      respondWith: (res: Promise<Response> | Response) => { revokedRes = res; },
    });
    expect((await revokedRes!).status).toBe(404);
  } finally {
    await act(async () => clearVideoSlot());
    Reflect.deleteProperty(navigator, 'serviceWorker');
  }
});

it('restricts sw.js media proxy to verified media URLs, rejects navigations, revokes on timeout/unmount, and expires stale entries', async () => {
  const { registerSwMediaStream } = await import('../src/renderer/lib/authenticated-stream');
  const origin = 'https://app.example.org';
  const handlers = new Map<string, (event: Record<string, unknown>) => void>();
  const upstreamFetch = vi.fn<typeof fetch>().mockResolvedValue(
    new Response('chunk', {
      status: 206,
      headers: {
        'Content-Type': 'video/mp4',
        'Content-Range': 'bytes 0-4/50000000',
        'Content-Disposition': 'inline; filename="demo.mp4"; filename*=UTF-8\'\'demo.mp4',
      },
    }),
  );
  const liveClients = new Map<string, { id: string }>([['client-1', { id: 'client-1' }]]);
  let fakeNow = 1_700_000_000_000;
  const FakeDate = Object.assign(function (...args: ConstructorParameters<typeof Date>) { return new Date(...args); }, {
    now: () => fakeNow,
  });

  runInNewContext(await readFile(join(import.meta.dirname, '../web-public/sw.js'), 'utf8'), {
    URL, Headers, Response, Date: FakeDate, fetch: upstreamFetch,
    self: {
      location: { origin },
      addEventListener: (name: string, fn: (event: Record<string, unknown>) => void) => handlers.set(name, fn),
      clients: {
        get: async (id: string) => liveClients.get(id),
        matchAll: async () => Array.from(liveClients.values()),
      },
      registration: { getNotifications: () => [], showNotification: () => {} },
    },
  });

  const postToSw = (data: Record<string, unknown>, clientId = 'client-1') => {
    let reply: unknown;
    handlers.get('message')!({
      origin,
      source: { id: clientId },
      data,
      ports: [{ postMessage: (msg: unknown) => { reply = msg; } }],
    });
    return reply as { ok?: boolean } | undefined;
  };
  const fetchFromSw = async (request: Request, clientId = 'client-1') => {
    let responded: Promise<Response> | Response | undefined;
    handlers.get('fetch')!({
      request,
      clientId,
      respondWith: (res: Promise<Response> | Response) => { responded = res; },
    });
    return await responded!;
  };

  // 1. Rejects arbitrary non-media targets, HTML specs, query params, credentials, and traversal paths.
  const digest = 'a'.repeat(64);
  const credentialedUrl = new URL(`https://token.example.org/api/evidence/TEST-1/${digest}`);
  credentialedUrl.username = 'alice';
  credentialedUrl.password = 'pw';
  const rejectedUrls = [
    'https://token.example.org/api/rpc',
    'https://token.example.org/api/events',
    'https://evil.example/steal',
    'https://token.example.org/api/evidence/TEST-1/spec:12345678',
    `https://token.example.org/api/evidence/TEST-1/${digest}?download=1`,
    credentialedUrl.href,
    `https://token.example.org/api/evidence/TEST-1/../../api/rpc`,
    `https://token.example.org/n/..%2f/api/evidence/TEST-1/${digest}`,
    'javascript:alert(1)',
  ];
  for (const [index, badUrl] of rejectedUrls.entries()) {
    const id = `rejected-id-${index.toString().padStart(4, '0')}`;
    expect(postToSw({ type: 'wy.media.register', id, url: badUrl, token: 'secret', credentials: 'include' })).toEqual({ ok: false });
    const res = await fetchFromSw(new Request(`${origin}/__wy_media_stream/${id}`));
    expect(res.status).toBe(404);
  }
  expect(upstreamFetch).not.toHaveBeenCalled();

  // 2. Accepts verified evidence, channel-media, and /n/<node> mesh URLs, but rejects navigation/document/non-GET requests.
  const validEvidenceId = 'valid-evidence-01';
  const validChannelId = 'valid-channel-02';
  const validMeshId = 'valid-mesh-03';
  expect(postToSw({ type: 'wy.media.register', id: validEvidenceId, url: `https://token.example.org/api/evidence/TEST-1/${digest}`, token: 'secret', credentials: 'include' })).toEqual({ ok: true });
  expect(postToSw({ type: 'wy.media.register', id: validChannelId, url: `https://token.example.org/api/channel-media/general/msg%3A1/${digest}`, token: 'secret', credentials: 'include' })).toEqual({ ok: true });
  expect(postToSw({ type: 'wy.media.register', id: validMeshId, url: `https://relay.example.org/n/mac-mini/api/evidence/DEM-1/${digest}`, token: 'secret', credentials: 'include' })).toEqual({ ok: true });

  // Navigation requests (mode: 'navigate', Sec-Fetch-Mode: navigate, or destination: 'document'/'iframe') are blocked with 403.
  const navReq = new Request(`${origin}/__wy_media_stream/${validEvidenceId}`, { headers: { 'Sec-Fetch-Mode': 'navigate', 'Sec-Fetch-Dest': 'document' } });
  Object.defineProperty(navReq, 'mode', { value: 'navigate' });
  expect((await fetchFromSw(navReq)).status).toBe(403);
  const iframeReq = new Request(`${origin}/__wy_media_stream/${validEvidenceId}`);
  Object.defineProperty(iframeReq, 'destination', { value: 'iframe' });
  expect((await fetchFromSw(iframeReq)).status).toBe(403);
  expect((await fetchFromSw(new Request(`${origin}/__wy_media_stream/${validEvidenceId}`, { method: 'POST' }))).status).toBe(405);
  // Another client cannot read a different client's registered stream.
  expect((await fetchFromSw(new Request(`${origin}/__wy_media_stream/${validEvidenceId}`), 'client-other')).status).toBe(403);
  expect(upstreamFetch).not.toHaveBeenCalled();

  // Upstream HTML and SVG responses are rejected with 415 so no active markup can be served on the app origin.
  upstreamFetch.mockResolvedValueOnce(new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  expect((await fetchFromSw(new Request(`${origin}/__wy_media_stream/${validEvidenceId}`))).status).toBe(415);
  upstreamFetch.mockResolvedValueOnce(new Response('<svg onload="alert(1)"/>', { status: 200, headers: { 'Content-Type': 'image/svg+xml' } }));
  expect((await fetchFromSw(new Request(`${origin}/__wy_media_stream/${validEvidenceId}`))).status).toBe(415);

  // Legitimate video range request succeeds for the owning client and preserves Content-Disposition.
  const proxyRes = await fetchFromSw(new Request(`${origin}/__wy_media_stream/${validMeshId}`, { headers: { Range: 'bytes=0-1023' } }));
  expect(proxyRes.status).toBe(206);
  expect(proxyRes.headers.get('content-disposition')).toBe('inline; filename="demo.mp4"; filename*=UTF-8\'\'demo.mp4');
  expect(proxyRes.headers.get('x-content-type-options')).toBe('nosniff');

  // 3. TTL expiration and client lifecycle cleanup invalidate stale mappings.
  fakeNow += 11 * 60 * 1000;
  expect((await fetchFromSw(new Request(`${origin}/__wy_media_stream/${validChannelId}`))).status).toBe(404);
  // Re-register and simulate owning tab closing without sending revoke.
  expect(postToSw({ type: 'wy.media.register', id: validChannelId, url: `https://token.example.org/api/channel-media/general/msg%3A1/${digest}`, token: 'secret', credentials: 'include' })).toEqual({ ok: true });
  liveClients.delete('client-1');
  expect((await fetchFromSw(new Request(`${origin}/__wy_media_stream/${validChannelId}`))).status).toBe(404);
  liveClients.set('client-1', { id: 'client-1' });

  // 4. Registration timeout and pre-confirmation abort both revoke the mapping so it cannot be accessed afterwards.
  vi.useFakeTimers();
  try {
    let capturedTimeoutId = '';
    const silentRegisterController = {
      postMessage: (data: Record<string, unknown>) => {
        if (data.type === 'wy.media.register') capturedTimeoutId = String(data.id);
        // Process message in SW WITHOUT replying on port2 to simulate a registration timeout.
        handlers.get('message')!({ origin, source: { id: 'client-1' }, data, ports: [] });
      },
    };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: silentRegisterController } });
    const pendingTimeout = registerSwMediaStream(
      `https://token.example.org/api/evidence/TEST-1/${digest}`,
      'secret',
      'include',
      new AbortController().signal,
    );
    await vi.advanceTimersByTimeAsync(600);
    expect(await pendingTimeout).toBeUndefined();
    expect(capturedTimeoutId).toBeTruthy();
    expect((await fetchFromSw(new Request(`${origin}/__wy_media_stream/${capturedTimeoutId}`))).status).toBe(404);

    // Pre-confirmation abort/unmount revokes before a delayed register can take effect.
    let capturedAbortId = '';
    let delayedRegister: (() => void) | undefined;
    const delayedController = {
      postMessage: (data: Record<string, unknown>, transfer?: MessagePort[]) => {
        if (data.type === 'wy.media.register') {
          capturedAbortId = String(data.id);
          delayedRegister = () => handlers.get('message')!({ origin, source: { id: 'client-1' }, data, ports: transfer ?? [] });
        } else {
          handlers.get('message')!({ origin, source: { id: 'client-1' }, data, ports: [] });
        }
      },
    };
    Object.defineProperty(navigator, 'serviceWorker', { configurable: true, value: { controller: delayedController } });
    const abortController = new AbortController();
    const pendingAbort = registerSwMediaStream(
      `https://token.example.org/api/evidence/TEST-1/${digest}`,
      'secret',
      'include',
      abortController.signal,
    );
    abortController.abort();
    expect(await pendingAbort).toBeUndefined();
    delayedRegister?.();
    expect((await fetchFromSw(new Request(`${origin}/__wy_media_stream/${capturedAbortId}`))).status).toBe(404);
  } finally {
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, 'serviceWorker');
  }
});
