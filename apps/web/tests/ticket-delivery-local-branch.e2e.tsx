// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import * as React from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import {
  PiRuntimeService, RpcRouter, TicketRouterService, fixedBudget, normalizeWrenyardServiceConfig,
  registerProjectHandlers, registerTicketHandlers,
} from '../../../tests/spec/_web-daemon';
import { renderPanelContent } from '../src/renderer/app/side-panel/views';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';

const { act } = React;
const branch = 'feat/foo';
const localTarget = { branch, push: false, isDefault: false };
const generation = 1;

async function setup(onTestFinished: (cleanup: () => Promise<void>) => void, autoPush = false, locked = false) {
  const workspace = await mkdtemp(join(await realpath(tmpdir()), 'ticket-delivery-local-branch-'));
  const checkout = join(workspace, 'checkout');
  const projectDir = join(workspace, 'projects', 'sample');
  await mkdir(projectDir, { recursive: true });
  const git = (...args: string[]) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' });
  git('init', '-q', '-b', 'trunk', checkout);
  git('-C', checkout, '-c', 'user.name=Fixture', '-c', 'user.email=noreply@github.com', 'commit', '--allow-empty', '-qm', 'Initial commit');
  git('-C', checkout, 'branch', branch);
  await writeFile(join(projectDir, 'sample.wyproj'), JSON.stringify({ name: 'sample', description: 'Sample project',
    hosts: { [hostname()]: checkout }, git: { default_branch: 'trunk', auto_push: autoPush } }));
  vi.stubEnv('WRENYARD_STATE_HOME', join(workspace, 'state'));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const config = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace } }, { configDir: workspace });
  const runtime = new PiRuntimeService({ readConfig: config });
  const budget = await fixedBudget();
  const service = new TicketRouterService(workspace, config, budget, runtime);
  const rpc = new RpcRouter();
  registerProjectHandlers(rpc, { workspaceRoot: workspace });
  registerTicketHandlers(rpc, service, runtime, config);
  await service.chat!.freezeBot();
  const api = createWorkspaceBridge((method, params) => rpc.invoke(method, params ?? {}) as Promise<WorkspaceResult<typeof method>>);
  const cache = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
  const container = document.body.appendChild(document.createElement('div'));
  const root = createRoot(container);
  onTestFinished(async () => {
    await act(() => root.unmount());
    container.remove();
    cache.clear();
    await service.stop();
    await runtime.shutdown();
    budget.close();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    await rm(workspace, { recursive: true, force: true });
  });
  const { key } = await api.ticket.create({ title: 'Deliver the ledger', project: 'sample', deliver_to: branch });
  if (locked) {
    const tree = await service.engine.projects.createWorktree('sample', undefined, { startRef: `refs/heads/${branch}` });
    await api.ticket.update({ key, worktree_id: tree.worktree_id });
  }
  const detailKey = ['workspace', generation, 'ticket', key];
  await Promise.all([
    cache.fetchQuery({ queryKey: detailKey, queryFn: () => api.ticket.get({ key }) }),
    cache.fetchQuery({ queryKey: [...detailKey, 'chat'], queryFn: () => api.ticket.chat.list({ key }) }),
    cache.fetchQuery({ queryKey: [...detailKey, 'sessions'], queryFn: () => api.ticket.session.list({ key }) }),
  ]);
  const invoke = vi.spyOn(rpc, 'invoke');
  await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value="regular">
    {renderPanelContent({ view: 'ticket', generation, ticketKey: key }, api, null)}
  </LayoutProvider></QueryClientProvider>));
  const property = container.querySelector('[data-property="delivery"]')!;
  return { api, key, property, invoke };
}

it.for([false, true])('copies read-only local branches with a bound worktree=%s', async (bound, { onTestFinished }) => {
  const { api, key, property, invoke } = await setup(onTestFinished, true, bound);
  const ticket = await api.ticket.get({ key });
  expect(ticket).toMatchObject({ deliver_to: branch, delivery_target: localTarget });
  const names = bound ? [`wrenyard/${ticket.meta!.worktree_id}`, branch] : [branch];
  expect(property.textContent).toBe(names.join('→'));
  expect(property.querySelector('select, [aria-label="推送目标"]')).toBeNull();
  const buttons = Array.from(property.querySelectorAll<HTMLButtonElement>('button.font-mono'));
  expect(buttons.map(button => button.textContent)).toEqual(names);
  const copy = vi.spyOn(navigator.clipboard, 'writeText');
  onTestFinished(() => { copy.mockRestore(); });
  for (const button of buttons) {
    await act(() => button.click());
    await vi.waitFor(() => expect(copy).toHaveBeenLastCalledWith(button.textContent));
  }
  expect(invoke).not.toHaveBeenCalledWith('ticket.update', expect.anything());
});
