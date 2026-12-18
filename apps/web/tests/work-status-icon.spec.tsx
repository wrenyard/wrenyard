import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it } from 'vitest';
import { WorkStatusIcon } from '../src/renderer/components/WorkStatusIcon';

it.each<[React.ComponentProps<typeof WorkStatusIcon>['status'], string, string, string, boolean]>([
  ['preparing', '准备工作树 / 变基 / 合入中', 'git-branch', 'success', true],
  [{ kind: 'preparing', stage: 'preflight' }, '正在准备工作树', 'git-branch', 'success', true],
  [{ kind: 'preparing', stage: 'rebase' }, '正在变基', 'git-branch', 'success', true],
  [{ kind: 'preparing', stage: 'merge' }, '正在合入', 'git-branch', 'success', true],
  [{ kind: 'preparing', stage: 'cleanup' }, '正在清理工作树', 'git-branch', 'success', true],
  ['system_wait', '等待系统资源 / 目标分支空闲', 'hourglass', 'muted-foreground', true],
  [{ kind: 'system_wait', stage: 'waiting_backoff' }, '退避重试中', 'hourglass', 'muted-foreground', true],
  ['ci', 'CI / 门禁执行中', 'flask-conical', 'success', true],
  [{ kind: 'waiting', blockers: ['DEMO-1'] }, '等待 DEMO-1', 'clock', 'muted-foreground', false],
  ['blocked', '已受阻', 'ban', 'destructive', false],
])('renders %j with a distinct work status icon', (status, label, icon, tone, pulse) => {
  const html = renderToStaticMarkup(<WorkStatusIcon status={status} />);
  expect(html).toContain(`aria-label="${label}"`);
  expect(html).toContain(`lucide-${icon}`);
  expect(html).toContain(`text-${tone}`);
  expect(html.includes('animate-pulse')).toBe(pulse);
  if (pulse) expect(html).toContain('motion-reduce:animate-none');
});
