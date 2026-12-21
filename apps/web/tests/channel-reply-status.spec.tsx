// @vitest-environment happy-dom
// @vitest-environment-options {"url":"app://localhost/index.html"}
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { defaultScheduler, notifyManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ChannelBotActivity } from '@wrenyard/protocol/channel';
import { expect, vi } from 'vitest';
import { defineSpecSuite, example, feature, rule } from '../../../tests/spec/_suite.ts';
import { ChannelStore, RpcRouter, registerChannelHandlers } from '../../../tests/spec/_web-daemon';
import { createWorkspaceBridge, type WorkspaceResult } from '../src/workspace-bridge';
import { LayoutProvider } from '../src/renderer/lib/layout';
import { ChannelConversation } from '../src/renderer/pages/channels/ChannelConversation';

type Phase = ChannelBotActivity['status'];

/** A conversation whose channel reports `runs`, on a fake one-second clock. */
async function mountConversation(layout: 'regular' | 'compact', status?: Phase, extra?: Partial<ChannelBotActivity>) {
  const dir = await mkdtemp(join(tmpdir(), '.reply-status-'));
  const store = new ChannelStore({ workspaceRoot: dir, stateRoot: dir });
  const rpc = new RpcRouter();
  const channel = await store.createChannel({ name: 'review', ownerBotId: 'owner' });
  const parent = await store.postMessage({ channelId: channel.id, authorKind: 'user', authorId: 'user', text: 'Review' });
  const threadRootId = layout === 'compact' ? parent.id : undefined;
  const activity = (status: Phase, extra: Partial<ChannelBotActivity> = {}): ChannelBotActivity =>
    ({ botId: 'owner', threadRootId, status, startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), ...extra });
  let runs: ChannelBotActivity[] = status ? [activity(status, extra)] : [];
  registerChannelHandlers(rpc, store, undefined, (id, thread) => id === channel.id && thread === threadRootId ? runs : []);
  let reads = 0;
  const api = createWorkspaceBridge((method, params) => {
    const result = rpc.invoke(method, params) as Promise<WorkspaceResult<typeof method>>;
    if (method === 'channel.message.list' || method === 'channel.thread.list') reads++;
    return result;
  }).channel;
  const cache = new QueryClient();
  const page = document.body.appendChild(document.createElement('div'));
  const root = createRoot(page);
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  notifyManager.setScheduler(queueMicrotask);
  await act(() => root.render(<QueryClientProvider client={cache}><LayoutProvider value={layout}>
    <ChannelConversation api={api} generation={1} channel={channel} threadRootId={threadRootId} members={[{ id: 'owner', name: '审阅员' }]} ticketsByKey={new Map()} />
  </LayoutProvider></QueryClientProvider>));
  const finishRead = async () => { await cache.getQueryCache().getAll()[0]?.promise; };
  await act(finishRead);
  return {
    activity, page, list: () => page.querySelector('ol'), row: () => page.querySelector<HTMLElement>('ol > li[data-bot-activity]'),
    setRuns(next: ChannelBotActivity[]) { runs = next; },
    /** Advance to the next poll and wait for its read; the count proves which poll interval is active. */
    async pollAfter(ms: number, count: number) {
      await act(async () => { vi.advanceTimersByTime(ms); expect(reads).toBe(count); await finishRead(); });
    },
    async send(text: string, count: number) {
      const input = page.querySelector('textarea')!;
      await act(() => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!.call(input, text);
        input.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await act(async () => {
        page.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
        await vi.waitFor(() => expect(reads).toBe(count));
        await finishRead();
      });
    },
    async dispose() {
      await act(() => root.unmount());
      notifyManager.setScheduler(defaultScheduler);
      cache.clear(); page.remove(); vi.useRealTimers(); vi.unstubAllGlobals();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

// Source: Independent Bot Harness spec, section 9 (2026-12-11): a working Bot shows only typing
// as the last row of its conversation, with no phase or elapsed time, and failures remain dismissible.
defineSpecSuite({ name: 'Channel bot activity row', requireItemIds: true, features: [feature('Channel conversations', [
  rule('CBA_1', 'A working Bot is the last row of its conversation', [
    example('CBA_1a', 'Show only typing as the last row, poll every second while it works and drop the row when the turn ends'),
    example('CBA_1b', 'Keep a dismissible failure row in the same place without fast polling'),
  ]),
])] }, {
  async verify_CBA_1a() { await verifyActivityRow('regular'); await verifyActivityRow('compact'); },
  async verify_CBA_1b() {
    const view = await mountConversation('regular', 'failed', { error: '请求超时' });
    try {
      const row = view.row()!;
      expect(row.querySelector('[role="alert"]')?.textContent).toBe('回复失败：请求超时');
      expect(view.list()?.lastElementChild).toBe(row);
      // A failure is not work in progress: the conversation keeps its slow poll.
      await view.pollAfter(29_999, 1);
      await view.pollAfter(1, 2);
      await act(() => row.querySelector<HTMLButtonElement>('button[aria-label="关闭 审阅员 的失败提示"]')!.click());
      expect(view.row()).toBeNull();
      await view.pollAfter(30_000, 3);
      expect(view.row()).toBeNull();
    } finally { await view.dispose(); }
  },
});

async function verifyActivityRow(layout: 'regular' | 'compact') {
  const view = await mountConversation(layout, 'typing');
  try {
    const row = view.row()!;
    expect(row.textContent).toContain('审阅员');
    expect(row.textContent).toContain('BOT');
    expect(row.textContent).toContain('正在输入…');
    expect(row.querySelector('[role="status"]')?.getAttribute('aria-label')).toBe('审阅员 正在输入…');
    expect(row.textContent).not.toMatch(/\d+\s*秒|排队|思考|查阅|撰写/);
    expect(view.list()?.lastElementChild).toBe(row);
    // The row is the one live status of the conversation: nothing stands between the list and the composer.
    expect(view.page.querySelectorAll('[role="status"], [role="alert"]')).toHaveLength(1);
    expect(view.list()?.contains(view.page.querySelector('[role="status"]'))).toBe(true);

    await view.pollAfter(999, 1);
    await view.pollAfter(1, 2);
    expect(view.row()?.textContent).toContain('正在输入…');
    expect(view.row()?.textContent).not.toMatch(/\d+\s*秒/);

    view.setRuns([]);
    await view.pollAfter(1000, 3);
    expect(view.row()).toBeNull();
    await view.pollAfter(29_999, 3);
    await view.pollAfter(1, 4);

    // A send invalidates the idle query immediately, before another timer fires.
    view.setRuns([view.activity('typing')]);
    await view.send('Check again', 5);
    expect(view.row()?.textContent).toContain('正在输入…');
    expect(view.page.textContent).toContain('Check again');
  } finally { await view.dispose(); }
}
