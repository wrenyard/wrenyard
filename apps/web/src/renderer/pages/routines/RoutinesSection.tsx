import { useState } from 'react';
import type { RoutineSchedule } from '@wrenyard/protocol/routine';
import { QueryError } from '@/renderer/components/query-error';
import { StatusLabel } from '@/renderer/components/status-label';
import { Timestamp } from '@/renderer/components/timestamp';
import { Button } from '@/renderer/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/renderer/components/ui/card';
import { FieldError, FieldLabel } from '@/renderer/components/ui/field';
import { Input } from '@/renderer/components/ui/input';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/renderer/components/ui/table';
import { Textarea } from '@/renderer/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipTrigger } from '@/renderer/components/ui/tooltip';
import { useConfirm } from '@/renderer/hooks/use-confirm';
import { errorMessage } from '../settings/model/settings.js';
import type { Routine } from '@/shell-contract';
import {
  ROUTINE_STATE_VIEW,
  WEEKDAYS,
  frequencyText,
  useCreateRoutineMutation,
  useDeleteRoutineMutation,
  useRunRoutineMutation,
  useRoutinesQuery,
  useUpdateRoutineMutation,
} from '../agents/queries.js';

/** One-line placeholder for an absent time. */
const NONE = '—';

const MODES = { interval: '固定间隔', at: '定点时刻', cron: 'Cron' };

function scheduleFields(mode: string, data: FormData): RoutineSchedule {
  if (mode === 'cron') return { cron: String(data.get('cron')).trim() };
  const days = data.getAll('days').map(String);
  const schedule: RoutineSchedule = days.length ? { days } : {};
  if (mode === 'at') {
    schedule.at = String(data.get('at')).trim().split(/[、,，\s]+/);
  } else {
    schedule.intervalMinutes = Number(data.get('intervalMinutes'));
    const start = data.get('start');
    const end = data.get('end');
    if (start || end) schedule.window = `${start}-${end}`;
  }
  return schedule;
}

function RoutineForm({ botId, item, onClose }: { botId: string; item?: Routine; onClose: () => void }) {
  const create = useCreateRoutineMutation();
  const update = useUpdateRoutineMutation();
  const save = item ? update : create;
  const [mode, setMode] = useState(item?.cron !== undefined ? 'cron' : item?.at !== undefined ? 'at' : 'interval');
  const [start, end] = item?.window?.split('-') ?? [];

  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const prompt = String(data.get('prompt')).trim();
    if (!prompt || save.isPending) return;
    const name = String(data.get('name')).trim();
    const fields = { prompt, ...(name && { name }), ...scheduleFields(mode, data) };
    if (item) update.mutate({ id: item.id, ...fields }, { onSuccess: onClose });
    else create.mutate({ botId, ...fields }, { onSuccess: onClose });
  };

  return (
    <form onSubmit={submit} className="flex flex-col gap-3 rounded-lg border border-border/55 bg-surface-container/50 p-4">
      <div role="radiogroup" aria-label="调度方式" className="flex flex-wrap items-center gap-4 text-sm">
        <span className="font-medium">调度方式</span>
        {Object.entries(MODES).map(([value, label]) => (
          <label key={value} className="flex items-center gap-1.5">
            <input type="radio" name="mode" value={value} checked={mode === value} onChange={() => setMode(value)} className="accent-primary" />
            {label}
          </label>
        ))}
      </div>
      {mode === 'interval' && (
        <div className="flex flex-wrap items-center gap-3">
          <FieldLabel>间隔（分钟）
            <Input name="intervalMinutes" type="number" className="w-24" min={1} max={10080} required defaultValue={item?.intervalMinutes ?? 5} />
          </FieldLabel>
          <div className="flex flex-wrap items-center gap-2 text-sm">
            <span>生效时段（可选）</span>
            <Input name="start" type="time" aria-label="时段开始" className="w-auto" defaultValue={start} />
            至
            <Input name="end" type="time" aria-label="时段结束" className="w-auto" defaultValue={end} />
          </div>
        </div>
      )}
      {mode === 'at' && (
        <FieldLabel className="flex-wrap">定点时刻
          <Input name="at" required className="w-56" placeholder="09:00、18:30" defaultValue={[item?.at].flat().join('、')} />
          <span className="text-xs font-normal text-muted-foreground">HH:MM，多个时刻用顿号分隔</span>
        </FieldLabel>
      )}
      {mode === 'cron' ? (
        <FieldLabel className="flex-wrap">Cron 表达式
          <Input name="cron" required className="w-56 font-mono" placeholder="0 9 * * 1-5" defaultValue={item?.cron} />
          <span className="text-xs font-normal text-muted-foreground">分 时 日 月 周，按本机时区</span>
        </FieldLabel>
      ) : (
        <div role="group" aria-label="星期" className="flex flex-wrap items-center gap-3 text-sm">
          <span className="font-medium">星期（可选）</span>
          {Object.entries(WEEKDAYS).map(([day, label]) => (
            <label key={day} className="flex items-center gap-1.5">
              <input type="checkbox" name="days" value={day} defaultChecked={item?.days?.includes(day)} className="accent-primary" />
              {label}
            </label>
          ))}
        </div>
      )}
      <Textarea name="prompt" required rows={2} placeholder="例行任务提示词" defaultValue={item?.prompt} />
      <div className="flex flex-wrap items-center gap-2">
        <FieldLabel>名称（可选）<Input name="name" maxLength={64} className="w-48" defaultValue={item?.name} /></FieldLabel>
        <Button type="button" variant="ghost" size="sm" className="ml-auto" onClick={onClose}>取消</Button>
        <Button type="submit" size="sm" disabled={save.isPending}>{item ? '保存' : '新建'}</Button>
      </div>
      {save.isError && <FieldError>{errorMessage(save.error)}</FieldError>}
    </form>
  );
}

/** Routines section: one bot's routine table with row actions and a create form. */
export function RoutinesSection(props: { botId: string; botName?: string; filter?: string }) {
  const routines = useRoutinesQuery();
  const update = useUpdateRoutineMutation();
  const run = useRunRoutineMutation();
  const remove = useDeleteRoutineMutation();
  const confirm = useConfirm();
  const [editor, setEditor] = useState<Routine | 'new' | null>(null);

  const filterKey = (props.filter ?? '').trim().toLowerCase();
  const items: Routine[] = (routines.data?.routines ?? []).filter((item) =>
    item.botId === props.botId && (filterKey === '' ? true : item.prompt.toLowerCase().includes(filterKey) || (item.name ?? '').trim().toLowerCase().includes(filterKey)),
  );

  const requestDelete = (item: Routine): void => {
    void confirm({
      title: '删除例行任务？',
      description: '删除后不会再触发。',
      confirmLabel: '删除',
      destructive: true,
    }).then((confirmed) => {
      if (confirmed) remove.mutate(item.id);
    });
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle>
          {props.botName || '例行任务'}
        </CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-4">
        {routines.isError && <QueryError query={routines} title="例行任务" />}
        {items.length === 0 ? (
          routines.isError ? null : (
            <p className="text-sm text-muted-foreground">
              {routines.isPending ? '正在加载例行任务…' : '暂无例行任务。'}
            </p>
          )
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>提示词</TableHead>
                <TableHead>频率</TableHead>
                <TableHead>状态</TableHead>
                <TableHead>下次运行</TableHead>
                <TableHead>上次错误</TableHead>
                <TableHead className="text-right">操作</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {items.map((item) => {
                const view = ROUTINE_STATE_VIEW[item.state];
                return (
                  <TableRow key={item.id}>
                    <TableCell>
                      {item.name !== undefined && item.name !== '' ? (
                        <>
                          <span className="block font-medium">{item.name}</span>
                          <Tooltip>
                            <TooltipTrigger render={<span className="mt-1 block max-w-[16rem] truncate text-xs text-muted-foreground" />}>
                              {item.prompt}
                            </TooltipTrigger>
                            <TooltipContent>{item.prompt}</TooltipContent>
                          </Tooltip>
                        </>
                      ) : (
                        <Tooltip>
                          <TooltipTrigger render={<span className="block max-w-[16rem] truncate font-medium" />}>
                            {item.prompt}
                          </TooltipTrigger>
                          <TooltipContent>{item.prompt}</TooltipContent>
                        </Tooltip>
                      )}
                    </TableCell>
                    <TableCell className="text-muted-foreground tabular-nums">
                      {frequencyText(item)}
                    </TableCell>
                    <TableCell>
                      <StatusLabel tone={view.tone} label={view.label} />
                    </TableCell>
                    <TableCell className="text-muted-foreground tabular-nums">
                      {item.nextRunAt === undefined ? NONE : <Timestamp value={item.nextRunAt} />}
                    </TableCell>
                    <TableCell className="max-w-[10rem] truncate text-xs">
                      {item.lastError === undefined ? NONE : (
                        <Tooltip>
                          <TooltipTrigger render={<span className="block max-w-[10rem] truncate text-destructive" />}>
                            {item.lastError}
                          </TooltipTrigger>
                          <TooltipContent>{item.lastError}</TooltipContent>
                        </Tooltip>
                      )}
                    </TableCell>
                    <TableCell>
                      <div className="flex shrink-0 items-center justify-end gap-1">
                        <Button variant="ghost" size="xs" onClick={() => setEditor(item)}>编辑</Button>
                        {item.state === 'active' && (
                          <Button variant="ghost" size="xs" disabled={update.isPending} onClick={() => update.mutate({ id: item.id, state: 'paused' })}>
                            暂停
                          </Button>
                        )}
                        {item.state === 'paused' && (
                          <Button variant="ghost" size="xs" disabled={update.isPending} onClick={() => update.mutate({ id: item.id, state: 'active' })}>
                            恢复
                          </Button>
                        )}
                        <Button variant="outline" size="xs" disabled={run.isPending} onClick={() => run.mutate(item.id)}>
                          立即运行
                        </Button>
                        <Button variant="ghost" size="xs" className="text-destructive" disabled={remove.isPending} onClick={() => requestDelete(item)}>
                          删除
                        </Button>
                      </div>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        )}
        {editor ? (
          <RoutineForm key={editor === 'new' ? 'new' : editor.id} botId={props.botId}
            item={editor === 'new' ? undefined : editor} onClose={() => setEditor(null)} />
        ) : (
          <Button variant="outline" size="sm" className="self-start" onClick={() => setEditor('new')}>
            新建例行任务
          </Button>
        )}
      </CardContent>
    </Card>
  );
}
