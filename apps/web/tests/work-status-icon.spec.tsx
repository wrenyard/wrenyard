import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { TicketQueueRow } from '@wrenyard/protocol/workspace';
import { WorkStatusIcon, WorkStatusText } from '../src/renderer/components/WorkStatusIcon';
import { workStatus } from '../src/renderer/pages/board/model';

// Source: unified ticket status and work queue spec, section 5.
const now = Date.parse('2026-06-01T12:00:00Z');
const idle = { idle_since: new Date(now - 61_000).toISOString() };
const running = (phase: NonNullable<TicketQueueRow['run_state']>['phase']) => ({ run_state: { phase } });
const decision = { channelId: 'channel', threadRootId: 'choice', messageId: 'choice', cardIndex: 0 };
type Motion = 'animate-spin' | 'animate-pulse' | undefined;

it.each<[string, Partial<TicketQueueRow>, string, string, Motion]>([
  ['等待决策', { decision, ...running('coding') }, 'message-circle-question-mark', 'warning', undefined],
  ['受阻', { status: 'blocked' }, 'triangle-alert', 'destructive', undefined],
  ['门禁未通过', { gateFailed: true, run_state: idle }, 'triangle-alert', 'destructive', undefined],
  ['合入冲突', { gateFailed: true, mergeConflict: true, run_state: idle }, 'triangle-alert', 'destructive', undefined],
  ['等待处理', { run_state: idle }, 'circle-pause', 'warning', undefined],
  ['正在编码', running('coding'), 'circle-dashed', 'foreground', 'animate-spin'],
  ['验收中', running('verifying'), 'circle-dashed', 'foreground', 'animate-spin'],
  ['正在交付', running('delivering'), 'circle-dashed', 'foreground', 'animate-spin'],
  ['正在评审', running('reviewing'), 'circle-dot', 'success', 'animate-pulse'],
  ['助手处理中', { gateFailed: true, ...running('bot_working') }, 'circle-dot', 'success', 'animate-pulse'],
  ['限流等待', running('paused_recoverable'), 'pause', 'muted-foreground', undefined],
  ['排队中', { status: 'todo' }, 'circle', 'faint-foreground', undefined],
  ['等待 DEMO-2', { status: 'todo', blockedBy: ['DEMO-2'] }, 'clock', 'muted-foreground', undefined],
  ['已完成', { status: 'done' }, 'circle-check', 'success', undefined],
])('ST-1 shows %s for %j', (label, fields, icon, tone, motion) => {
  const row: TicketQueueRow = { key: 'DEMO-1', title: 'Export totals', type: 'task', project: 'demo', status: 'in_progress', labels: [],
    priority: 'medium', activeSessions: 0, updated_at: new Date(now).toISOString(), ...fields };
  const status = workStatus(row, now, false, new Map([['DEMO-2', { status: 'in_progress' }]]));
  const html = renderToStaticMarkup(<WorkStatusIcon status={status} />);
  const classes = html.match(/<svg[^>]* class="([^"]*)"/)![1].split(' ');
  expect(html).toContain(`aria-label="${label}"`);
  expect(classes).toEqual(expect.arrayContaining([`lucide-${icon}`, `text-${tone}`]));
  expect(classes.filter(name => /^animate-/.test(name))).toEqual(motion ? [motion] : []);
  if (motion) expect(classes).toEqual(expect.arrayContaining(['motion-reduce:animate-none', '[[data-motion=reduce]_&amp;]:animate-none']));
  expect(renderToStaticMarkup(<WorkStatusText status={status} />)).toContain(`>${label}</span>`);
});
