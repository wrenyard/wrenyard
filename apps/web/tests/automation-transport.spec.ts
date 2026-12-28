// @vitest-environment happy-dom
// @vitest-environment-options {"url":"https://app.wrenyard.com/"}
// Spec test ST-2: cross-device pipeline.list aggregation, strict env routing via Mesh,
// offline device blocking without misrouting, and pipeline.* SSE event refresh.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PipelineLogsResult, PipelineRunSummary, PipelineSummary } from '@wrenyard/protocol/pipeline';
import { queryClient, shouldInvalidatePipelineQuery } from '../src/renderer/app/query-client';
import { DEVICE_OFFLINE_NOTICE } from '../src/renderer/lib/offline-owner';
import type { NodeTransport } from '../src/renderer/lib/node-transport';
import { routeWorkspaceEvent } from '../src/renderer/lib/web-bridge';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

const hostedPage = 'https://app.wrenyard.com';
const hosted = 'https://api.wrenyard.com';
const local = 'http://127.0.0.1:47821';
const tunnelA = 'https://a.example';
const tunnelB = 'https://b.example';

const nodeIdOf = (name: string) => {
  const hex = Array.from(name.toLowerCase()).map(char => char.charCodeAt(0).toString(16).padStart(2, '0')).join('').padEnd(12, '0');
  return `${hex.slice(0, 8)}-0000-4000-8000-${hex.slice(0, 12)}`;
};

type Call = { url: string; method: string; params: Record<string, unknown> };
type Reply = Response | Error | ((init?: RequestInit) => Response | Error | Promise<Response | Error>);

const offline = () => new TypeError('Failed to fetch');
const health = (envName: string, extra: object = {}): Reply => () =>
  Response.json({ ok: true, web: {}, nodeId: nodeIdOf(envName), envName, version: '2.0.0', ...extra });

function createNetwork() {
  const replies = new Map<string, Reply>();
  const calls: Call[] = [];
  const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const body = init?.body ? JSON.parse(String(init.body)) as { method?: string; params?: Record<string, unknown> } : {};
    calls.push({ url, method: body.method ?? 'GET', params: body.params ?? {} });
    const reply = replies.get(url);
    if (!reply) throw new Error(`Unexpected fetch ${url}`);
    const value = typeof reply === 'function' ? await reply(init) : reply;
    if (value instanceof Error) throw value;
    return value;
  });
  const rpc = (base: string, handlers: Record<string, (params: Record<string, unknown>) => unknown>) => {
    replies.set(`${base}/api/rpc`, init => {
      const { method, params } = JSON.parse(String(init?.body)) as { method: string; params: Record<string, unknown> };
      const handler = handlers[method];
      if (!handler) throw new Error(`Unexpected RPC ${method} on ${base}`);
      return Response.json({ result: handler(params) });
    });
  };
  return {
    fetchMock,
    calls,
    rpc,
    healthReply: (base: string, reply: Reply) => replies.set(`${base}/api/health`, reply),
    rpcCalls: () => calls.filter(call => call.url.endsWith('/api/rpc')),
  };
}

function makePipeline(overrides: Partial<PipelineSummary> & { project: string; id: string; name: string; env: string }): PipelineSummary {
  const { project, id, name, env, ...rest } = overrides;
  return {
    project,
    local: false,
    enabled: true,
    pendingCoalesce: false,
    config: {
      id,
      name,
      env,
      enabled: true,
      trigger: { kind: 'manual' },
      review: [],
      command: `echo ${id}`,
      detached: false,
      notify: 'failure',
    },
    ...rest,
  };
}

function makeRun(overrides: Partial<PipelineRunSummary> & { runId: string; project: string; pipelineId: string; env: string }): PipelineRunSummary {
  return {
    pipelineName: overrides.pipelineId,
    status: 'succeeded',
    triggerType: 'manual',
    triggerSource: 'manual',
    triggerReason: 'Web UI 手动触发',
    detached: false,
    createdAt: '2026-12-25T10:00:00.000Z',
    ...overrides,
  };
}

let transports: NodeTransport[] = [];

async function setupTransport(net: ReturnType<typeof createNetwork>) {
  vi.resetModules();
  window.happyDOM.setURL(`${hostedPage}/automation`);
  localStorage.clear();
  sessionStorage.clear();
  vi.stubGlobal('fetch', net.fetchMock);
  const { transport } = await import('../src/renderer/lib/node-transport');
  transports.push(transport);
  await transport.refresh();
  return transport;
}

beforeEach(() => {
  transports = [];
  queryClient.clear();
});

afterEach(() => {
  for (const transport of transports) transport.stop();
  queryClient.clear();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ST-2: cross-device pipeline aggregation, Mesh routing, and offline guard', () => {
  it('aggregates pipeline.list across online nodes and routes control/logs strictly to the owning env node over Mesh', async () => {
    const net = createNetwork();
    const nodeBId = nodeIdOf('build-linux');
    const meshBaseB = `${tunnelA}/n/${nodeBId}`;

    // Local unreachable; browser reaches Node A directly and Node B via Mesh forwarding on Node A.
    net.healthReply(local, offline());
    const aHealth = health('mac-mini', {
      mesh: {
        nodes: [
          { nodeId: nodeIdOf('mac-mini'), envName: 'mac-mini', version: '2.0.0', ageMs: 0 },
          { nodeId: nodeBId, envName: 'build-linux', version: '2.0.0', ageMs: 500, reach: 'mesh' },
        ],
      },
    });
    net.healthReply(hosted, aHealth);
    net.healthReply(tunnelA, aHealth);
    net.healthReply(`${hosted}/n/${nodeBId}`, health('build-linux'));
    net.healthReply(meshBaseB, health('build-linux'));

    const runA = makeRun({ runId: 'run-a-1', project: 'alpha', pipelineId: 'lint', env: 'mac-mini' });
    const runB = makeRun({ runId: 'run-b-1', project: 'beta', pipelineId: 'deploy', env: 'build-linux', status: 'running' });

    const pipelineA = makePipeline({ project: 'alpha', id: 'lint', name: 'Lint', env: 'mac-mini', local: true, lastRun: runA });
    const pipelineBStaleOnA = makePipeline({ project: 'beta', id: 'deploy', name: 'Deploy', env: 'build-linux', local: false });
    const pipelineBLiveOnB = makePipeline({
      project: 'beta',
      id: 'deploy',
      name: 'Deploy',
      env: 'build-linux',
      local: true,
      activeRunId: 'run-b-1',
      lastRun: runB,
    });

    const logsB: PipelineLogsResult = {
      runId: 'run-b-1',
      content: 'deploying on linux\n',
      offset: 0,
      nextOffset: 19,
      truncated: false,
      eof: true,
    };

    const aHandlers = {
      'project.catalog': () => [],
      'pipeline.list': () => ({ pipelines: [pipelineA, pipelineBStaleOnA] }),
      'pipeline.runs': () => ({ runs: [runA], hasMore: false }),
      'pipeline.trigger': () => ({ run: runA }),
    };
    const bHandlers = {
      'project.catalog': () => [],
      'pipeline.list': () => ({ pipelines: [pipelineBLiveOnB] }),
      'pipeline.runs': () => ({ runs: [runB], hasMore: false }),
      'pipeline.logs': () => logsB,
      'pipeline.trigger': () => ({ run: runB }),
      'pipeline.stop': () => ({ run: { ...runB, status: 'cancelled' }, stopped: true }),
      'pipeline.toggle': (p: Record<string, unknown>) => ({
        pipeline: { ...pipelineBLiveOnB, enabled: Boolean(p.enabled) },
      }),
    };
    net.rpc(hosted, aHandlers);
    net.rpc(tunnelA, aHandlers);
    net.rpc(`${hosted}/n/${nodeBId}`, bHandlers);
    net.rpc(meshBaseB, bHandlers);

    const transport = await setupTransport(net);
    const bridge = createWorkspaceBridge((method, params, signal) =>
      transport.invoke<WorkspaceResult<typeof method>>(method, params, signal),
    );

    // 1. Cross-device aggregation merges both nodes and keeps owning node's live state authoritative.
    const listed = await bridge.pipeline.list();
    expect(listed.pipelines.map(p => `${p.project}:${p.config.id}`)).toEqual(['alpha:lint', 'beta:deploy']);
    const deploy = listed.pipelines.find(p => p.config.id === 'deploy')!;
    expect(deploy.activeRunId).toBe('run-b-1');
    expect(deploy.lastRun?.status).toBe('running');

    // Secondary node requests scope `env` to the owning node so secondary daemons skip redundant Mesh fan-out.
    const listCalls = net.rpcCalls().filter(c => c.method === 'pipeline.list');
    const secondaryListCall = listCalls.find(c => c.url.includes(`/n/${nodeBId}/api/rpc`));
    expect(secondaryListCall?.params).toMatchObject({ env: 'build-linux', includeDisabled: true });

    // Clear recorded list RPCs before asserting strict per-env routing.
    const startIdx = net.rpcCalls().length;

    // 2. Runs, logs, trigger, stop, toggle for beta:deploy go ONLY to build-linux via Mesh, never to mac-mini.
    const runs = await bridge.pipeline.runs({ project: 'beta', pipelineId: 'deploy' });
    expect(runs.runs.map(r => r.runId)).toEqual(['run-b-1']);

    const logs = await bridge.pipeline.logs({ runId: 'run-b-1', project: 'beta', pipelineId: 'deploy', offset: 0 });
    expect(logs.content).toBe('deploying on linux\n');

    await bridge.pipeline.toggle({ project: 'beta', pipelineId: 'deploy', enabled: false });
    await bridge.pipeline.trigger({ project: 'beta', pipelineId: 'deploy', reason: 'manual' });
    await bridge.pipeline.stop({ runId: 'run-b-1', project: 'beta', pipelineId: 'deploy' });

    const routedCalls = net.rpcCalls().slice(startIdx);
    expect(routedCalls.map(c => c.method)).toEqual([
      'pipeline.runs',
      'pipeline.logs',
      'pipeline.toggle',
      'pipeline.trigger',
      'pipeline.stop',
    ]);
    for (const call of routedCalls) {
      expect(call.url).toContain(`/n/${nodeBId}/api/rpc`);
    }
  });

  it('blocks control and log RPCs for an offline owning device without misrouting to online nodes', async () => {
    const net = createNetwork();
    net.healthReply(local, health('mac-mini', {
      nodes: { peers: [{ name: 'mac-mini', tunnel: tunnelA }, { name: 'offline-box', tunnel: tunnelB }], relay: { enabled: false } },
    }));
    net.healthReply(tunnelA, offline());
    net.healthReply(tunnelB, offline());
    net.healthReply(hosted, offline());

    const offlineLastRun = makeRun({ runId: 'run-offline-1', project: 'gamma', pipelineId: 'release', env: 'offline-box' });
    const offlinePipeline = makePipeline({
      project: 'gamma',
      id: 'release',
      name: 'Release',
      env: 'offline-box',
      local: false,
      lastRun: offlineLastRun,
    });

    net.rpc(local, {
      'project.catalog': () => [],
      'pipeline.list': () => ({ pipelines: [offlinePipeline] }),
    });

    const transport = await setupTransport(net);
    const bridge = createWorkspaceBridge((method, params, signal) =>
      transport.invoke<WorkspaceResult<typeof method>>(method, params, signal),
    );

    const listed = await bridge.pipeline.list();
    expect(listed.pipelines).toHaveLength(1);
    expect(listed.pipelines[0]!.config.env).toBe('offline-box');

    const beforeCount = net.rpcCalls().length;

    await expect(bridge.pipeline.runs({ project: 'gamma', pipelineId: 'release' })).rejects.toThrow(DEVICE_OFFLINE_NOTICE);
    await expect(bridge.pipeline.logs({ runId: 'run-offline-1', project: 'gamma', pipelineId: 'release' })).rejects.toThrow(DEVICE_OFFLINE_NOTICE);
    await expect(bridge.pipeline.logs({ runId: 'run-offline-1' })).rejects.toThrow(DEVICE_OFFLINE_NOTICE);
    await expect(bridge.pipeline.trigger({ project: 'gamma', pipelineId: 'release' })).rejects.toThrow(DEVICE_OFFLINE_NOTICE);
    await expect(bridge.pipeline.stop({ runId: 'run-offline-1', project: 'gamma', pipelineId: 'release' })).rejects.toThrow(DEVICE_OFFLINE_NOTICE);
    await expect(bridge.pipeline.toggle({ project: 'gamma', pipelineId: 'release', enabled: false })).rejects.toThrow(DEVICE_OFFLINE_NOTICE);

    // Crucial: ZERO RPC calls were leaked or misrouted to the online local node.
    expect(net.rpcCalls().slice(beforeCount)).toEqual([]);
  });

  it('refreshes pipeline queries on pipeline.run.updated and dispatches pipeline-log-chunk SSE events', async () => {
    const listKey = ['workspace', 3, 'pipelines'] as const;
    const targetRunsKey = ['workspace', 3, 'pipeline-runs', 'alpha', 'build'] as const;
    const otherRunsKey = ['workspace', 3, 'pipeline-runs', 'beta', 'deploy'] as const;
    queryClient.setQueryData(listKey, { pipelines: [] });
    queryClient.setQueryData(targetRunsKey, { runs: [], hasMore: false });
    queryClient.setQueryData(otherRunsKey, { runs: [], hasMore: false });

    expect(shouldInvalidatePipelineQuery(listKey, 'alpha', 'build')).toBe(true);
    expect(shouldInvalidatePipelineQuery(targetRunsKey, 'alpha', 'build')).toBe(true);
    expect(shouldInvalidatePipelineQuery(otherRunsKey, 'alpha', 'build')).toBe(false);

    routeWorkspaceEvent('pipeline.run.updated', { project: 'alpha', pipelineId: 'build' }, 'pipeline-service');

    await vi.waitFor(() => {
      expect(queryClient.getQueryState(listKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(targetRunsKey)?.isInvalidated).toBe(true);
    });
    expect(queryClient.getQueryState(otherRunsKey)?.isInvalidated).toBe(false);

    const receivedChunks: unknown[] = [];
    const onChunk = (event: Event) => { receivedChunks.push((event as CustomEvent).detail); };
    window.addEventListener('pipeline-log-chunk', onChunk);
    try {
      const payload = { project: 'alpha', pipelineId: 'build', runId: 'run-1', stream: 'stdout', chunk: 'hello\n', offset: 0, seq: 0 };
      routeWorkspaceEvent('pipeline.log.chunk', payload, 'pipeline-service');
      expect(receivedChunks).toEqual([payload]);
    } finally {
      window.removeEventListener('pipeline-log-chunk', onChunk);
    }
  });
});
