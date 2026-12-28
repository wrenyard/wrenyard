// Source: Desktop V2 Spec 06, evidence media and acceptance workbench.
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
    PiRuntimeService,
    RpcRouter,
    TicketRouterService,
    fixedBudget,
    normalizeWrenyardServiceConfig,
    registerProjectHandlers,
    registerTicketHandlers, recordTestDelivery,
    renderTerminalPng,
    resolveWebEvidence,
} from '../../../tests/spec/_web-daemon';
import { createVerifiedEvidenceHandler } from '@wrenyard/paths/evidence';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { EvidenceGallery, galleryItem } from '../src/renderer/pages/tickets/EvidenceGallery';
import { adaptiveDetailMediaLayout, classifyGalleryLayout, galleryGridClassName } from '../src/renderer/pages/tickets/MediaLoading';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

let dir: string;
let rpc: RpcRouter;
const call = <T,>(method: string, params: unknown) => rpc.invoke(method, params) as Promise<T>;
const api = createWorkspaceBridge((method, params) => call<WorkspaceResult<typeof method>>(method, params ?? {}));
const png = await renderTerminalPng(['Export finished']);
const sha = createHash('sha256').update(png).digest('hex');
let ticket: WorkspaceResult<'ticket.get'>;
let file: string;
let url: string;
const generation = 3;
let activeWorkspace: string;
let serve: ReturnType<typeof createVerifiedEvidenceHandler>;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), '.evidence-'));
  vi.stubEnv('WRENYARD_STATE_HOME', dir);
  const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: dir } }, { configDir: dir });
  const runtime = new PiRuntimeService({ readConfig });
  const service = new TicketRouterService(dir, readConfig, await fixedBudget(), runtime);
  rpc = new RpcRouter();
  registerProjectHandlers(rpc, { workspaceRoot: dir });
  registerTicketHandlers(rpc, service, runtime, readConfig);
  const { key } = await api.ticket.create({ title: 'Review export', status: 'todo' });
  await api.ticket.transition({ key, to: 'in_progress' });
  const folder = join(dir, 'evidence', key);
  await mkdir(folder, { recursive: true });
  file = join(folder, 'acceptance-1700000000000.png');
  await writeFile(file, png);
  await recordTestDelivery(dir, key, [file]);
  ticket = await api.ticket.get({ key });
  activeWorkspace = dir;
  url = `/api/evidence/${key}/${sha}`;
  serve = createVerifiedEvidenceHandler(url => resolveWebEvidence(url, () => activeWorkspace));
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

describe('Web evidence responses', () => {
  it('serves the registered bytes and reports their type and length on HEAD', async () => {
    const head = await serve(new Request(`http://localhost${url}`, { method: 'HEAD' }));
    expect(head.status).toBe(200);
    expect(head.body).toBeNull();
    expect(head.headers.get('content-type')).toBe('image/png');
    expect(head.headers.get('content-length')).toBe(String(png.length));
    expect(head.headers.get('accept-ranges')).toBe('bytes');
    const whole = await serve(new Request(`http://localhost${url}`));
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(png);
  });

  it.each([['bytes=0-0', 0, 0], ['bytes=12-31', 12, 31], ['bytes=9-', 9, png.length - 1],
    ['bytes=-16', png.length - 16, png.length - 1], ['bytes=8-9999999', 8, png.length - 1]] as const)(
    'streams the exact requested bytes for %s', async (range, start, end) => {
      const res = await serve(new Request(`http://localhost${url}`, { headers: { range } }));
      expect(res.status).toBe(206);
      expect(res.headers.get('content-range')).toBe(`bytes ${start}-${end}/${png.length}`);
      expect(res.headers.get('content-length')).toBe(String(end - start + 1));
      expect(Buffer.from(await res.arrayBuffer())).toEqual(png.subarray(start, end + 1));
    });

  it.each(['bytes=-0', `bytes=${png.length}-`, 'bytes=3-2', 'bytes=0-1,3-4', 'bytes=-', 'items=0-1'])(
    'returns an unsatisfiable range response for %s', async range => {
      const res = await serve(new Request(`http://localhost${url}`, { headers: { range } }));
      expect(res.status).toBe(416);
      expect(res.headers.get('content-range')).toBe(`bytes */${png.length}`);
      expect(res.body).toBeNull();
    });

  it('rejects changed files even after verifying and caching their original content', async () => {
    expect((await serve(new Request(`http://localhost${url}`, { method: 'HEAD' }))).status).toBe(200);
    const changed = Buffer.from(png);
    changed[40] ^= 1;
    await writeFile(file, changed);
    expect((await serve(new Request(`http://localhost${url}`))).status).toBe(404);
  });

  it('refuses symlinked evidence directories even when their bytes match', async () => {
    const moved = join(dir, 'moved');
    const folder = join(dir, 'evidence', ticket.key);
    await rename(folder, moved);
    await symlink(moved, folder, 'dir');
    expect((await serve(new Request(`http://localhost${url}`))).status).toBe(404);
  });

  it('rejects unknown digests, unsupported methods and inactive endpoints', async () => {
    expect((await serve(new Request(`http://localhost${url.replace(sha, '0'.repeat(64))}`))).status).toBe(404);
    expect((await serve(new Request(`http://localhost${url}`, { method: 'POST' }))).status).toBe(405);
    activeWorkspace = '';
    expect((await serve(new Request(`http://localhost${url}`))).status).toBe(404);
  });
});

describe('Evidence workbench', () => {
  it('renders the same verified screenshot in the workbench overview and the channel evidence view', async () => {
    const cache = new QueryClient();
    const ticketQueryKey = ['workspace', generation, 'ticket', ticket.key];
    cache.setQueryData(ticketQueryKey, ticket);
    await cache.fetchQuery({ queryKey: [...ticketQueryKey, 'chat'], queryFn: () => api.ticket.chat.list({ key: ticket.key }) });
    // The thread carries delivered evidence as one card; the card opens the same verified gallery as a channel.
    const card = cache.getQueryData<WorkspaceResult<'ticket.chat.list'>>([...ticketQueryKey, 'chat'])!.messages.find(message => message.cards?.[0]?.kind === 'evidence')!.cards![0];
    expect(card).toMatchObject({ kind: 'evidence', ticketKey: ticket.key, artifacts: [{ uri: ticket.meta!.acceptance_evidence[0].uri, mediaType: 'image' }] });
    const artifact = ticket.meta!.acceptance_evidence[0];
    const render = (target: { view: 'ticket'; ticketKey: string } | { view: 'evidence'; card: typeof card }) =>
      renderToStaticMarkup(<QueryClientProvider client={cache}>{renderPanelContent({ ...target, generation: 3 }, api, null)}</QueryClientProvider>);
    const workbench = render({ view: 'ticket', ticketKey: ticket.key });
    // Source: three-column workbench spec §7.2 & Rich Message layer ST-1.
    const overview = workbench.match(/<section[^>]*aria-label="验收条目"[^>]*>(.*?)<\/section>/s)?.[1];
    const thread = workbench.match(/<section[^>]*aria-label="Thread"[^>]*>(.*?)<\/section>/s)?.[1];
    expect(overview).toContain(`src="${url}?w=320"`);
    expect(overview!.split(`src="${url}?w=320"`)).toHaveLength(2);
    expect(thread).toContain('data-card-kind="evidence"');
    expect(thread).toContain(`data-card-thumbnail=""`);
    expect(thread!.split(`src="${url}?w=320"`)).toHaveLength(2);
    const gallery = render({ view: 'evidence', card });
    const priorCard = { ...card, artifacts: [{ uri: `ticket-preview://evidence/1/${ticket.key}/${sha}`, mediaType: 'image' as const }] };
    expect(render({ view: 'evidence', card: priorCard })).toBe(gallery);
    for (const text of [`src="${url}?w=1080"`, `${artifact.width} × ${artifact.height}`, '2023-11-14T22:13:20.000Z',
      '放大图片']) expect(gallery).toContain(text);
    for (const html of [workbench, gallery]) {
      expect(html).not.toContain(`src="${url}"`);
      expect(html).not.toContain('src="state:');
      expect(html).not.toContain('SHA-256');
      expect(html.replace(/<[^>]*>/g, '')).not.toContain(sha);
    }
    cache.clear();
  });

  it('renders unified grid cards without hr dividers and shows compact single-line metadata with capturedAt in tooltip', () => {
    const artifact = ticket.meta!.acceptance_evidence[0];
    const item = galleryItem(ticket.key, { ...artifact, uri: 'export.png' });
    const timestamp = '2026-12-02T08:00:00Z';
    const html = renderToStaticMarkup(<EvidenceGallery items={[item,
      { ...item, width: 0, capturedAt: timestamp }, { ...item, src: undefined, height: undefined, capturedAt: ' ' }]} />);
    expect(html).not.toContain('<hr');
    expect(html.match(/<\/?figure\b/g)).toEqual(['<figure', '</figure', '<figure', '</figure', '<figure', '</figure']);
    expect(html).toContain('data-evidence-gallery-grid="landscape"');
    const figcaptions = Array.from(html.matchAll(/<figcaption\b([^>]*)>(.*?)<\/figcaption>/gs));
    expect(figcaptions).toHaveLength(3);
    expect(figcaptions[0][2]).toContain('export.png');
    expect(figcaptions[0][2]).toContain(`${artifact.width} × ${artifact.height}`);
    expect(figcaptions[0][1]).not.toContain('采集时间');
    expect(figcaptions[1][1]).toContain(`采集时间 ${timestamp}`);
    expect(figcaptions[1][2]).not.toContain('×');
    expect(figcaptions[2][2]).toContain('export.png');
    expect(figcaptions[2][2]).not.toContain('×');
    expect(figcaptions[2][1]).not.toContain('采集时间');
    expect(html).toContain('无法加载预览');
    expect(renderToStaticMarkup(<EvidenceGallery items={[]} />)).toBe('<p>暂无证据附件</p>');
  });

  it.each(['mp4', 'webm', 'mov'])('renders a click-to-play poster instead of preloading a %s recording', extension => {
    const item = galleryItem(ticket.key, { ...ticket.meta!.acceptance_evidence[0], kind: 'video', uri: `clip.${extension}` });
    const html = renderToStaticMarkup(<EvidenceGallery items={[item]} />);
    expect(html).not.toContain('<video');
    expect(html).toContain('data-video-poster=""');
    expect(html).toContain(`aria-label="播放视频 · clip.${extension}"`);
    expect(html).toContain(`aria-label="放大视频 · clip.${extension}"`);
  });

  it('computes adaptive gallery columns, anti-upscaling bounds, and viewport caps while keeping strip and thumbnailGrid unchanged', () => {
    expect(classifyGalleryLayout([{ width: 1440, height: 900 }])).toBe('single');
    expect(classifyGalleryLayout([{ width: 390, height: 844 }, { width: 390, height: 844 }])).toBe('portrait');
    expect(classifyGalleryLayout([{ width: 390, height: 844 }, { width: 390, height: 844 }, { width: 390, height: 844 }])).toBe('portrait');
    expect(classifyGalleryLayout([{ width: 1440, height: 900 }, { width: 1440, height: 900 }])).toBe('landscape');
    expect(classifyGalleryLayout([{ width: 1440, height: 900 }, { width: 390, height: 844 }])).toBe('landscape');
    expect(classifyGalleryLayout([{ width: 1440, height: 900 }, { width: 390, height: 844 }, { width: 390, height: 1400 }])).toBe('landscape');

    expect(galleryGridClassName({ mode: 'single', count: 1, compact: false })).toBe('grid grid-cols-1 justify-items-center');
    expect(galleryGridClassName({ mode: 'portrait', count: 2, compact: false })).toContain('@[420px]:grid-cols-2');
    expect(galleryGridClassName({ mode: 'portrait', count: 2, compact: false })).not.toContain('@[720px]:grid-cols-3');
    expect(galleryGridClassName({ mode: 'portrait', count: 3, compact: false })).toContain('@[720px]:grid-cols-3');
    expect(galleryGridClassName({ mode: 'landscape', count: 2, compact: false })).toContain('@[560px]:grid-cols-2');
    expect(galleryGridClassName({ mode: 'portrait', count: 3, compact: true })).toBe('grid grid-cols-2 gap-2.5');
    expect(galleryGridClassName({ mode: 'landscape', count: 2, compact: true })).toBe('grid grid-cols-1 gap-3');

    const lowResSingle = adaptiveDetailMediaLayout({ width: 360, height: 240, compact: false, mediaType: 'image', mode: 'single' });
    expect(lowResSingle.mediaStyle).toEqual({ maxWidth: 'min(100%, 360px)' });
    expect(lowResSingle.mediaClassName).toContain('w-auto');
    expect(lowResSingle.mediaClassName).toContain('h-auto');
    expect(lowResSingle.mediaClassName).toContain('max-w-full');
    expect(lowResSingle.mediaClassName).toContain('object-contain');
    expect(lowResSingle.mediaClassName).toContain('max-h-[65vh]');
    expect(lowResSingle.mediaClassName).not.toContain('object-cover');
    expect(lowResSingle.placeholderStyle).toEqual({ aspectRatio: '360 / 240', maxWidth: 'min(100%, 360px)' });

    const desktopLandMulti = adaptiveDetailMediaLayout({ width: 1600, height: 900, dimensions: [1080, 608], compact: false, mediaType: 'image', mode: 'landscape' });
    expect(desktopLandMulti.mediaStyle).toEqual({ maxWidth: 'min(100%, 1080px)' });
    expect(desktopLandMulti.mediaClassName).toContain('max-h-[40vh]');
    expect(desktopLandMulti.mediaClassName).toContain('object-contain');
    expect(desktopLandMulti.mediaClassName).not.toContain('object-cover');

    const desktopPortMulti = adaptiveDetailMediaLayout({ width: 390, height: 844, compact: false, mediaType: 'image', mode: 'portrait' });
    expect(desktopPortMulti.mediaStyle).toEqual({ maxWidth: 'min(100%, 390px)' });
    expect(desktopPortMulti.mediaClassName).toContain('max-h-[44vh]');
    expect(desktopPortMulti.mediaClassName).toContain('object-contain');
    expect(desktopPortMulti.placeholderClassName).toContain('max-h-[44vh]');

    const mobileSingle = adaptiveDetailMediaLayout({ width: 390, height: 844, compact: true, mediaType: 'image', mode: 'single' });
    expect(mobileSingle.mediaClassName).toContain('max-h-[60dvh]');
    expect(mobileSingle.mediaClassName).toContain('object-contain');
    expect(mobileSingle.mediaClassName).not.toContain('object-cover');

    const mobileMulti = adaptiveDetailMediaLayout({ width: 390, height: 1500, compact: true, mediaType: 'image', mode: 'portrait' });
    expect(mobileMulti.mediaClassName).toContain('max-h-[45dvh]');
    expect(mobileMulti.mediaClassName).toContain('object-contain');
    expect(mobileMulti.placeholderClassName).toContain('max-h-[45dvh]');

    const desktopVideo = adaptiveDetailMediaLayout({ width: 1280, height: 720, compact: false, mediaType: 'video', mode: 'landscape' });
    expect(desktopVideo.mediaClassName).toContain('max-h-[40vh]');
    expect(desktopVideo.mediaClassName).toContain('object-contain');
    expect(desktopVideo.mediaStyle).toEqual({ maxWidth: 'min(100%, 1280px)' });

    const artifact = ticket.meta!.acceptance_evidence[0];
    const item = galleryItem(ticket.key, { ...artifact, uri: 'export.png' });
    const stripHtml = renderToStaticMarkup(<EvidenceGallery items={[item]} strip />);
    expect(stripHtml).toContain(`src="${url}?w=320"`);
    expect(stripHtml).toContain('aspect-video');
    const gridHtml = renderToStaticMarkup(<EvidenceGallery items={[item]} thumbnailGrid />);
    expect(gridHtml).toContain(`src="${url}?w=320"`);
    expect(gridHtml).toContain('grid-cols-4');
  });
});
