// L3 half of evidence-gallery.spec.tsx: these tests start real child processes (git, sh, ps). The in-process cases stay in
// evidence-gallery.spec.tsx. docs/development.md describes the test tiers.
// Source: Desktop V2 Spec 06, evidence media and acceptance workbench.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
import { TicketCiPanel } from '../src/renderer/pages/tickets/TicketDetailTabs';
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

describe('Evidence workbench', () => {

  // Branch delivery automation spec B3. The workbench expands actual command output through the CI log RPC.
  it('expands the recorded exit and paged output of a failed spec command', async () => {
    const checkout = join(dir, 'checkout');
    execFileSync('git', ['init', '-qb', 'main', checkout]);
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'chore: initialize fixture'], { cwd: checkout });
    await call('project.register', { project: 'export', description: 'Export fixture', checkout_path: checkout, git_remote: checkout });
    const item = { id: 'ST-1', feature: 'Export', rule: 'reports errors', example: 'invalid input', kind: 'example' as const,
      status: 'passed' as const, command: `printf 'first line\\n<last line>\\n' >&2; exit 7` };
    const { key } = await api.ticket.create({ title: 'Review invalid export', project: 'export', spec_tests: [item] });
    const worktree = await call<{ worktree_id: string; path: string }>('project.worktree.create', { project: 'export' });
    await writeFile(join(worktree.path, 'report.txt'), 'export');
    execFileSync('git', ['add', 'report.txt'], { cwd: worktree.path });
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '-qm', 'feat: export report'], { cwd: worktree.path });
    await api.ticket.update({ key, worktree_id: worktree.worktree_id });
    await api.ticket.transition({ key, to: 'in_progress' });
    await expect(api.ticket.deliver({ key })).rejects.toMatchObject({ data: { code: 'failed_spec_tests' } });
    const detail = await api.ticket.get({ key });
    const { ci } = detail;
    const uri = ci.items[0].log_uri!;
    const page = await api.ticket.ci.log({ key, uri });
    expect(page).toMatchObject({ expired: false, nextCursor: null });
    expect(page.chunks.every(chunk => chunk.s === 'err')).toBe(true);
    expect(page.chunks.map(chunk => chunk.d).join('')).toBe('first line\n<last line>\n');
    const cache = new QueryClient();
    const queryKey = ['workspace', generation, 'ticket', key, 'ci-log', uri, false];
    const render = () => renderToStaticMarkup(<QueryClientProvider client={cache}>
      <TicketCiPanel ticket={detail} api={api} generation={generation} />
    </QueryClientProvider>);
    cache.setQueryData(queryKey, { pages: [page], pageParams: [0] });
    const html = render();
    for (const text of ['<details', '<summary', 'printf', '单据', '退出 7']) expect(html).toContain(text);
    expect(html.replaceAll(/<\/?span\b[^>]*>/g, '')).toContain('first line\n&lt;last line&gt;');
    for (const text of ['ST-1', 'Export', 'reports errors', 'invalid input', 'Legacy inline output']) expect(html).not.toContain(text);
    expect(html).not.toContain('state://evidence/');
    await rm(join(dir, uri.slice('state://'.length)));
    cache.setQueryData(queryKey, { pages: [await api.ticket.ci.log({ key, uri })], pageParams: [0] });
    expect(render()).toContain('日志已过期');
    cache.clear();
  });
});
