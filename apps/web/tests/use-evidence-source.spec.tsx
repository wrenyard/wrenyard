// @vitest-environment happy-dom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fetchMedia = vi.hoisted(() => vi.fn<(path: string, options: { signal: AbortSignal }) => Promise<Response>>());
let generation: number;
let target: { base: string; token: string };
vi.mock('../src/renderer/lib/web-bridge', () => ({ createWebBridge: vi.fn() }));
vi.mock('../src/renderer/lib/web-transport', () => ({ apiFetch: fetchMedia }));
vi.mock('../src/renderer/lib/node-transport', () => ({
  transport: { mediaTarget: () => ({ target }), workspaceGeneration: () => generation },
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
  target = { base: 'https://node.example.org', token: '' };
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
  expect(fetchMedia.mock.calls[0][1].signal.aborted).toBe(false);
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
  const { signal } = fetchMedia.mock.calls[0][1];
  await render(path);
  expect(signal.aborted).toBe(false);
  await render();
  expect(signal.aborted).toBe(true);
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

it('limits idle blobs to 128 MiB without revoking a visible preview or retaining oversized media', async () => {
  function sizedResponse(mib: number) {
    const response = new Response();
    const blob = new Blob();
    vi.spyOn(blob, 'size', 'get').mockReturnValue(mib * 1024 * 1024);
    vi.spyOn(response, 'blob').mockResolvedValue(blob);
    return response;
  }
  fetchMedia.mockImplementation(async () => sizedResponse(65));
  await render(evidence(0), evidence(1));
  await render(evidence(0), evidence(2));
  await render(evidence(0));
  expect(URL.revokeObjectURL).toHaveBeenCalledExactlyOnceWith('blob:2');
  fetchMedia.mockResolvedValueOnce(sizedResponse(129));
  expect(await render(evidence(0), evidence(3))).toEqual(['blob:1', 'blob:4']);
  expect(await render(evidence(0), evidence(2))).toEqual(['blob:1', 'blob:3']);
  expect(URL.revokeObjectURL).toHaveBeenLastCalledWith('blob:4');
});
