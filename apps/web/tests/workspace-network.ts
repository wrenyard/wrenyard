import { vi } from 'vitest';
import type { WorkspaceVcsStatusResult } from '@wrenyard/protocol/workspace';

export const first = 'http://127.0.0.1:47821';
export const second = 'https://peer.example';
export const alternate = 'https://alternate.example';

type Device = { name: string; path: string; vcs: WorkspaceVcsStatusResult | Error; online: boolean; rpc: (method: string, params: Record<string, unknown>) => unknown };

export function workspaceVcs(overrides: Partial<WorkspaceVcsStatusResult>): WorkspaceVcsStatusResult {
  return { branch: 'main', head: null, upstream: 'origin/main', ahead: 0, behind: 0, entries: [], ...overrides };
}

export function workspaceNetwork() {
  const devices = new Map<string, Device>();
  const calls: { base: string; method: string; params: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', async (input: string | URL, init?: RequestInit) => {
    const url = new URL(input);
    const device = devices.get(url.origin);
    if (!device?.online) throw new TypeError('Device unavailable');
    if (url.pathname === '/api/health') return Response.json({ ok: true, envName: device.name,
      nodes: { peers: [{ name: 'Peer', tunnel: second }, { name: 'Alternate', tunnel: alternate }], relay: { enabled: false } } });
    if (url.pathname === '/api/events') return new Response(new ReadableStream(), { headers: { 'Content-Type': 'text/event-stream' } });
    if (url.pathname !== '/api/rpc') throw new Error(`Unexpected request ${url.pathname}`);
    const { method, params } = JSON.parse(String(init?.body));
    calls.push({ base: url.origin, method, params });
    if (method === 'health.ping') return Response.json({ result: { ok: true } });
    if (method === 'daemon.status') return Response.json({ result: { workspaceRoot: device.path } });
    if (method === 'workspace.vcs.status') return Response.json(device.vcs instanceof Error
      ? { error: { message: device.vcs.message } } : { result: device.vcs });
    try { return Response.json({ result: await device.rpc(method, params) }); }
    catch (error) { return Response.json({ error: { message: (error as Error).message } }); }
  });
  const device = (base: string, name: string, rpc: Device['rpc'], vcs: Device['vcs'] = workspaceVcs({ head: `${name}-revision` })) => {
    const entry: Device = { name, rpc, path: `/workspace/${name}`, vcs, online: true };
    devices.set(base, entry);
    return entry;
  };
  return { device, calls };
}