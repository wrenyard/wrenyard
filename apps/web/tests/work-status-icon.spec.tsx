import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import type { TicketQueueRow } from '@wrenyard/protocol/workspace';
import { WorkStatusIcon, WorkStatusText } from '../src/renderer/components/WorkStatusIcon';
import { WAITING_REASON_LABEL, waitingStatusText } from '../src/renderer/lib/conversation/describe';
import { autoResumeDetail, diskWaitDetail, formatLiveStage, pauseDetail, workSeverity, workStatus } from '../src/renderer/pages/board/model';

const now = Date.parse('2026-06-01T12:00:00Z');
const idle = { idle_since: new Date(now - 61_000).toISOString() };
const running = (phase: NonNullable<TicketQueueRow['run_state']>['phase']) => ({ run_state: { phase } });
const decision = { channelId: 'channel', threadRootId: 'choice', messageId: 'choice', cardIndex: 0 };
const quotaPause = {
  reason: 'upstream_paused' as const,
  pause_kind: 'upstream_quota' as const,
  pause_detail: 'HTTP 429',
  paused_at: new Date(now).toISOString(),
  resume_after: new Date(now + 180_000).toISOString(),
  count: 1,
};
const unavailablePause = {
  ...quotaPause,
  pause_kind: 'upstream_unavailable' as const,
  pause_detail: 'HTTP 503',
};

it.each<[string, Partial<TicketQueueRow>, string, string, 'warning' | 'error' | undefined]>([
  ['等待决策', { decision, ...running('cooking') }, 'lucide-message-circle-question-mark', 'warning', 'warning'],
  ['主目录冲突', { status: 'blocked', blocked_kind: 'dirty_target', blocked_severity: 'warning', auto_resume: { kind: 'checkout_ready', branch: 'main', paths: ['src/app.ts'] } }, 'lucide-triangle-alert', 'warning', 'warning'],
  ['合入冲突', { status: 'blocked', blocked_kind: 'conflict', blocked_severity: 'warning' }, 'lucide-triangle-alert', 'warning', 'warning'],
  ['合入冲突', { gateFailed: true, mergeConflict: true, run_state: idle }, 'lucide-triangle-alert', 'warning', 'warning'],
  ['磁盘不足', { status: 'blocked', blocked_kind: 'disk_space', blocked_severity: 'warning' }, 'lucide-triangle-alert', 'warning', 'warning'],
  ['磁盘不足', { status: 'todo', waitingReason: 'disk_space', waitingDetail: { availableBytes: Math.round(3.2 * 1024 ** 3), requiredBytes: 6 * 1024 ** 3 } }, 'lucide-triangle-alert', 'warning', 'warning'],
  ['模型不可用', { status: 'blocked', blocked_kind: 'agent_unavailable', blocked_severity: 'warning' }, 'lucide-triangle-alert', 'warning', 'warning'],
  ['停滞待查', { run_state: idle }, 'lucide-circle-pause', 'warning', 'warning'],
  ['工作树异常', { status: 'blocked', blocked_kind: 'worktree_damaged', blocked_severity: 'error' }, 'lucide-octagon-alert', 'destructive', 'error'],
  ['系统异常', { status: 'blocked', blocked_kind: 'system_error', blocked_severity: 'error' }, 'lucide-octagon-alert', 'destructive', 'error'],
  ['严重门禁失败', { status: 'blocked', blocked_kind: 'gate_failed', blocked_severity: 'error' }, 'lucide-octagon-alert', 'destructive', 'error'],
  ['严重门禁失败', { gateFailed: true, run_state: idle }, 'lucide-octagon-alert', 'destructive', 'error'],
  ['受阻', { status: 'blocked' }, 'lucide-octagon-alert', 'destructive', 'error'],
  ['排队中', { status: 'todo' }, 'lucide-circle', 'faint-foreground', undefined],
  ['等待 DEMO-2', { status: 'todo', blockedBy: ['DEMO-2'] }, 'lucide-clock', 'muted-foreground', undefined],
  ['已完成', { status: 'done' }, 'lucide-circle-check', 'success', undefined],
])('renders static status icon and severity for %s (%j)', (label, fields, iconClass, tone, severity) => {
  const row: TicketQueueRow = {
    key: 'DEMO-1', title: 'Export totals', type: 'task', project: 'demo', status: 'in_progress', labels: [],
    priority: 'medium', activeSessions: 0, updated_at: new Date(now).toISOString(), ...fields,
  };
  const status = workStatus(row, now, false, new Map([['DEMO-2', { status: 'in_progress' }]]));
  expect(workSeverity(status)).toBe(severity);
  const html = renderToStaticMarkup(<WorkStatusIcon status={status} />);
  const classes = html.match(/<svg[^>]* class="([^"]*)"/)![1].split(' ');
  expect(html).toContain(`aria-label="${label}"`);
  expect(classes).toEqual(expect.arrayContaining([iconClass, `text-${tone}`]));
  expect(renderToStaticMarkup(<WorkStatusText status={status} />)).toContain(`>${label}</span>`);
});

it.each<[string, Partial<TicketQueueRow>, 'cooking' | 'reviewing' | 'merging' | 'waiting', string]>([
  ['编码中', running('cooking'), 'cooking', 'muted-foreground'],
  ['验收中', running('reviewing'), 'reviewing', 'muted-foreground'],
  ['验收中', { gateFailed: true, ...running('reviewing') }, 'reviewing', 'muted-foreground'],
  ['交付中', running('merging'), 'merging', 'muted-foreground'],
  ['等待设备计算资源', running('waiting'), 'waiting', 'muted-foreground'],
  ['模型限流', { run_state: { phase: 'waiting' }, upstream_paused: { ...quotaPause, resume_after: new Date(now - 1000).toISOString() } }, 'waiting', 'muted-foreground'],
  ['模型暂不可用', { run_state: { phase: 'waiting' }, upstream_paused: { ...unavailablePause, resume_after: new Date(now - 1000).toISOString() } }, 'waiting', 'muted-foreground'],
])('renders restrained monochrome 24x24 animated inline SVG for %s (%j)', (label, fields, iconKind, tone) => {
  const row: TicketQueueRow = {
    key: 'DEMO-1', title: 'Export totals', type: 'task', project: 'demo', status: 'in_progress', labels: [],
    priority: 'medium', activeSessions: 0, updated_at: new Date(now).toISOString(), ...fields,
  };
  const status = workStatus(row, now, false);
  expect(workSeverity(status)).toBeUndefined();
  const html = renderToStaticMarkup(<WorkStatusIcon status={status} />);
  expect(html).toContain(`aria-label="${label}"`);
  expect(html).toContain('viewBox="0 0 24 24"');
  expect(html).toContain('stroke="currentColor"');
  expect(html).toContain('stroke-width="1.5"');
  expect(html.match(/stroke-width="/g)).toHaveLength(1);
  expect(html).not.toContain('fill="currentColor"');
  expect(html).toContain(`data-status-icon="${iconKind}"`);
  if (iconKind === 'cooking') {
    expect(html).toContain('a1.5 1.5 0 0 1 1.5 1.5 6.5 6 0 0 1-13 0A1.5 1.5 0 0 1 4.5 13Z');
  }
  if (iconKind === 'merging') {
    expect(html).toContain('cx="18" cy="18" r="3"');
    expect(html).toContain('class="work-merging-node" cx="6" cy="6" r="3"');
    expect(html).toContain('d="M18 15a9 9 0 0 0-9-9"');
  }
  if (iconKind === 'waiting') {
    expect(html).toContain('cx="12" cy="12" r="10"');
    const opacityMatch = html.match(/<circle[^>]*cx="12" cy="12" r="10"[^>]*opacity="([^"]+)"/);
    expect(Number(opacityMatch?.[1])).toBeGreaterThanOrEqual(0.5);
  }
  const classes = html.match(/<svg[^>]* class="([^"]*)"/)![1].split(' ');
  expect(classes).toEqual(expect.arrayContaining([
    'work-status-svg',
    `work-icon-${iconKind}`,
    `text-${tone}`,
    'motion-reduce:animate-none',
    '[[data-motion=reduce]_&amp;]:animate-none',
  ]));
  expect(classes.some(name => name.startsWith('lucide-'))).toBe(false);
  expect(renderToStaticMarkup(<WorkStatusText status={status} />)).toContain(`>${label}</span>`);
});

it('defines CSS keyframes and reduced-motion degradation for all 4 animated monochrome icons', () => {
  const css = readFileSync(resolve(import.meta.dirname, '../src/renderer/globals.css'), 'utf8');
  for (const keyframe of ['work-cooking-steam', 'work-cooking-toss', 'work-reviewing-sweep', 'work-merging-flow', 'work-waiting-orbit']) {
    expect(css).toContain(`@keyframes ${keyframe}`);
  }
  expect(css).toContain('transform-origin: 12px 12px;');
  expect(css).toContain('transform-origin: 10.5px 16px;');
  expect(css).toContain('stroke-dashoffset: 20;');
  expect(css).toContain('@media (prefers-reduced-motion: reduce)');
  expect(css).toContain('html[data-motion="reduce"] .work-status-svg');
});

it('formats disk wait byte comparisons in 1-decimal GB and respects blocker/offline precedence', () => {
  const gib = 1024 ** 3;
  expect(diskWaitDetail({ availableBytes: Math.round(3.2 * gib), requiredBytes: 6 * gib })).toBe('剩余 3.2 GB / 需 6.0 GB');
  expect(diskWaitDetail({ availableBytes: 0, requiredBytes: 6 * gib })).toBe('剩余 0.0 GB / 需 6.0 GB');
  expect(diskWaitDetail(undefined)).toBeUndefined();

  const row: TicketQueueRow = {
    key: 'DEMO-1', title: 'Export totals', type: 'task', project: 'demo', status: 'todo', labels: [],
    priority: 'medium', activeSessions: 0, updated_at: new Date(now).toISOString(),
    blockedBy: ['DEMO-2'], waitingReason: 'disk_space',
    waitingDetail: { availableBytes: Math.round(3.2 * gib), requiredBytes: 6 * gib },
  };
  expect(workStatus(row, now, false, new Map([['DEMO-2', { status: 'in_progress' }]]))).toEqual({ kind: 'waiting', blockers: ['DEMO-2'] });
  expect(workStatus(row, now, false, new Map([['DEMO-2', { status: 'done' }]]))).toEqual({
    kind: 'disk_space', detail: row.waitingDetail,
  });
  expect(workStatus(row, now, true, new Map([['DEMO-2', { status: 'done' }]]))).toBe('queued');
});

it('formats concise pause, auto-resume, live-stage, and conversation waiting copy without jargon or repetition', () => {
  expect(pauseDetail(quotaPause, now)).toBe('模型限流 (HTTP 429) · 3 分钟后重试');
  expect(pauseDetail({ ...quotaPause, pause_detail: 'rate_limit' }, now)).toBe('模型限流 · 3 分钟后重试');
  expect(pauseDetail(quotaPause, now + 240_000)).toBe('模型限流 (HTTP 429)');
  expect(pauseDetail(unavailablePause, now)).toBe('模型暂不可用 (HTTP 503) · 3 分钟后重试');
  expect(autoResumeDetail({ kind: 'checkout_ready', branch: 'main', paths: ['src/app.ts'] })).toBe('清理 main 重叠改动（src/app.ts）后自动继续');

  expect(formatLiveStage({ kind: 'waiting_backoff', phase: 'waiting', label: '基础设施退避等待', detail: 'board_locked', retry_at: new Date(now + 5000).toISOString() })).toEqual({
    label: '等待继续',
    detail: undefined,
  });
  expect(formatLiveStage({ kind: 'waiting_backoff', phase: 'waiting', label: '限流等待', detail: '基础设施退避' })).toEqual({
    label: '等待设备计算资源',
    detail: undefined,
  });
  expect(formatLiveStage({ kind: 'waiting_backoff', phase: 'waiting', label: '等待排载', detail: '服务热切恢复' })).toEqual({
    label: '等待设备计算资源',
    detail: undefined,
  });
  expect(formatLiveStage({ kind: 'waiting_backoff', phase: 'waiting', label: '等待模型恢复', detail: 'HTTP 429' }, quotaPause)).toEqual({
    label: '模型限流',
    detail: 'HTTP 429',
  });
  expect(formatLiveStage({ kind: 'waiting_backoff', phase: 'waiting', label: '等待模型恢复', detail: 'HTTP 503' }, unavailablePause)).toEqual({
    label: '模型暂不可用',
    detail: 'HTTP 503',
  });

  expect(WAITING_REASON_LABEL).toEqual({
    admission: '等待模型就绪',
    recovery: '等待模型恢复',
    quota_exhausted: '免费额度耗尽',
  });
  expect(waitingStatusText({ reason: 'recovery' })).toBe('等待恢复 · 重试时间未知');
  expect(waitingStatusText({ reason: 'quota_exhausted' })).toBe('免费额度耗尽 · 恢复时间未知');
  const retryAt = new Date(2026, 5, 1, 9, 5, 3).toISOString();
  expect(waitingStatusText({ reason: 'admission', retryAt })).toBe('等待恢复 · 09:05:03 重试');
  expect(waitingStatusText({ reason: 'quota_exhausted', retryAt })).toBe('免费额度耗尽 · 09:05:03 恢复');
});
