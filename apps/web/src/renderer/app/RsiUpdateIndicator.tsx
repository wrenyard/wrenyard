import { useEffect, useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import type { ExternalUpdateStatus, UpdateStatusResult } from '@wrenyard/protocol/daemon';
import { cn } from 'cn';
import { StatusDot, StatusLabel } from '../components/status-label';
import { Button } from '../components/ui/button';
import { shell } from '../lib/desktop';
import { formatRelativeUpdated } from '../lib/format';
import type { WorkspaceResult } from '../../workspace-bridge';

type RouterSnapshot = Pick<WorkspaceResult<'router.status'>, 'active' | 'slots'>;
const steps = ['发现新提交', '构建与检查', '排空', '切换'];
const phaseStep = { pending: 0, building: 1, draining: 2, switching: 3 } as const;
const failedStep = new Map([['build', 1], ['building', 1], ['check', 1], ['probe', 1],
  ['drain', 2], ['draining', 2], ['switch', 3], ['switching', 3]]);

function statusLabel(status: ExternalUpdateStatus, router?: RouterSnapshot) {
  switch (status.phase) {
    case 'up_to_date': return '已是最新';
    case 'pending': return `有 ${status.changes.length} 项待上线`;
    case 'building': return '正在构建';
    case 'draining': return router ? `等待 ${router.active} 个任务完成` : '正在排空';
    case 'switching': return '正在切换';
    case 'failed': return '更新失败';
  }
}

function UpdateProgress({ status, router }: { status: ExternalUpdateStatus; router?: RouterSnapshot }) {
  if (status.phase === 'up_to_date') return null;
  const failed = status.phase === 'failed';
  const current = status.phase === 'failed' ? (failedStep.get(status.error?.stage ?? '') ?? 0) : phaseStep[status.phase];
  const activeKeys = [...new Set(router?.slots.filter(slot => !slot.paused).map(slot => slot.ticket_key))];
  return <div className="space-y-2">
    <ol aria-label="更新进度" className="grid grid-cols-4">
      {steps.map((label, index) => <li key={label} aria-current={current === index ? 'step' : undefined}
        className={cn('relative flex min-w-0 flex-col items-center gap-2 text-center text-[11px]',
          current === index ? 'font-semibold text-foreground' : 'text-muted-foreground')}>
        {index > 0 && <span aria-hidden="true" className={cn('absolute right-1/2 top-1.5 h-px w-full', index <= current ? 'bg-primary/45' : 'bg-border')} />}
        <span className="z-10 grid size-3 place-items-center bg-popover">
          <StatusDot tone={index < current ? 'success' : index === current && failed ? 'danger' : 'idle'} />
        </span>
        {label}
      </li>)}
    </ol>
    {status.phase === 'draining' && <p className="text-xs text-muted-foreground">
      {router ? <>还有 <span className="font-mono tabular-nums">{router.active}</span> 个任务在跑{activeKeys.length > 0 && <>（<span className="font-mono tabular-nums">{activeKeys.join('、')}</span>）</>}，跑完自动切换</> : '任务结束后自动切换'}
    </p>}
    {failed && <div className="space-y-1 text-xs">
      {status.error && <p className="line-clamp-2 text-destructive" title={status.error.summary}>{status.error.summary}</p>}
      <p className="text-muted-foreground">失败的版本不会自动重试，{status.target?.branch && <code>{status.target.branch} </code>}有新提交时会再试。</p>
    </div>}
  </div>;
}

export function RsiUpdateIndicator({ result, router, onOpenTicket }: {
  result?: UpdateStatusResult; router?: RouterSnapshot; onOpenTicket: (key: string) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  if (!result?.available) return null;
  const { status, stale } = result;
  const latest = status.phase === 'up_to_date';
  const failed = status.phase === 'failed';
  const moving = status.phase === 'building' || status.phase === 'draining' || status.phase === 'switching';
  const label = statusLabel(status, router);
  const tone = failed ? 'danger' : stale ? 'warning' : moving ? 'running' : latest ? 'success' : 'idle';
  const { current, target, changes } = status;
  const now = Date.now();
  return <details className="mt-2 border-t border-border pt-1" onToggle={event => { if (!event.currentTarget.open) setExpanded(false); }}>
    <summary className="cursor-pointer rounded-md px-2 py-2 text-xs hover:bg-surface-container">
      <span className="ml-1 font-medium">RSI 更新</span>
      <StatusLabel className="float-right text-xs" tone={tone} label={label} />
    </summary>
    <div className="space-y-3 px-2 py-1">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 rounded-lg bg-surface-container-low px-3 py-2 text-xs">
        <dt className="text-muted-foreground">当前</dt>
        <dd>{current.slot && `${current.slot} · `}<code className="select-text" title={current.commit}>{current.commit.slice(0, 8)}</code>
          {current.installedAt && <> · <time dateTime={current.installedAt}>{formatRelativeUpdated(current.installedAt, now)}</time></>}</dd>
        {!latest && target && <><dt className="text-muted-foreground">目标</dt>
          <dd>{target.branch && <><code>{target.branch}</code> · </>}<code className="select-text" title={target.commit}>{target.commit.slice(0, 8)}</code></dd></>}
      </dl>
      {latest ? <p className="text-xs text-muted-foreground">已是最新，没有待上线的变更</p> : <>
        <UpdateProgress status={status} router={router} />
        <section className="border-t border-border/70 pt-2">
          <h3 className="mb-1 text-xs font-semibold">将要上线（{changes.length}）</h3>
          <ul>
            {(expanded ? changes : changes.slice(0, 8)).map(change => <li key={change.commits.join(',') || change.subject}>
              {change.ticketKey ? <button type="button" className="flex w-full items-baseline gap-2 rounded-lg px-1.5 py-1 text-left text-xs hover:bg-surface-container focus-visible:outline-2 focus-visible:outline-ring"
                onClick={() => { if (change.ticketKey) onOpenTicket(change.ticketKey); }} title={change.ticketTitle ?? change.subject}>
                <span className="shrink-0 font-mono text-primary">{change.ticketKey}</span>
                <span className="truncate">{change.ticketTitle ?? change.subject}</span>
              </button> : <span className="block truncate px-1.5 py-1 text-xs text-muted-foreground" title={change.subject}>{change.subject}</span>}
            </li>)}
          </ul>
          {changes.length > 8 && <Button size="sm" variant="ghost" aria-expanded={expanded} className="mt-1" onClick={() => setExpanded(!expanded)}>
            {expanded ? '收起变更' : `另外 ${changes.length - 8} 项`}
          </Button>}
        </section>
      </>}
      <p className="text-xs text-muted-foreground">
        {stale ? <StatusLabel tone="warning" label="更新器超过 10 分钟没有报告状态" /> : <>状态更新于 <time dateTime={status.updatedAt}>{formatRelativeUpdated(status.updatedAt, now)}</time></>}
      </p>
    </div>
  </details>;
}

export function useRsiUpdate(active: boolean, generation: number, open: boolean) {
  const query = useQuery({ queryKey: ['update-status', generation], queryFn: () => shell.update.status(), enabled: active,
    retry: false, refetchInterval: open ? 5000 : 30_000 });
  const { refetch } = query;
  useEffect(() => { if (active && open) void refetch(); }, [active, open, refetch]);
  return query.data;
}
