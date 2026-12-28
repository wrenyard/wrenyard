import type { RoutineSchedule } from '@wrenyard/protocol/routine';
import { formatDateTime, formatElapsedMs } from '@/renderer/lib/format';
import type { Routine, RoutineRunRecord, RoutineRunStatus, RoutineRunTrigger } from '@/shell-contract';
import { frequencyText } from '../agents/queries';

const WEEKDAY_NAMES = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'] as const;
const MAX_FALLBACK_TITLE_LEN = 48;

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function startOfLocalDay(timestamp: number): number {
  const date = new Date(timestamp);
  return new Date(date.getFullYear(), date.getMonth(), date.getDate()).getTime();
}

/**
 * Display title of a routine: uses its explicit name when set, otherwise the
 * first non-empty line of its prompt (trimmed and bounded for compact display).
 */
export function routineTitle(routine: Pick<Routine, 'name' | 'prompt'>): string {
  const explicit = routine.name?.trim();
  if (explicit) return explicit;
  const firstLine = routine.prompt
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .find((line) => line.length > 0);
  if (!firstLine) return '未命名例行任务';
  if (firstLine.length <= MAX_FALLBACK_TITLE_LEN) return firstLine;
  return `${firstLine.slice(0, MAX_FALLBACK_TITLE_LEN)}…`;
}

/** Prefill prompt sent back to the bot's main DM when creating a routine. */
export function routineCreateDraft(): string {
  return '请帮我创建一个新的例行任务：';
}

/** Prefill prompt sent back to the bot's main DM when editing an existing routine. */
export function routineEditDraft(
  routine: Pick<Routine, 'name' | 'prompt' | 'intervalMinutes' | 'window' | 'days' | 'at' | 'cron'>,
): string {
  return `请帮我修改例行任务「${routineTitle(routine)}」（当前计划：${frequencyText(routine)}）：`;
}

function formatCronDays(dowField: string): string | null {
  if (dowField === '*' || dowField === '?') return '每天';
  if (dowField === '1-5') return '工作日';
  if (dowField === '0,6' || dowField === '6,0' || dowField === '6,7' || dowField === '0,7') return '周末';
  const parts = dowField.split(',');
  const labels: string[] = [];
  for (const part of parts) {
    if (!/^[0-7]$/.test(part)) return null;
    const index = Number(part) % 7;
    const label = WEEKDAY_NAMES[index];
    if (!label) return null;
    if (!labels.includes(label)) labels.push(label);
  }
  return labels.length > 0 ? labels.join('、') : null;
}

/**
 * Best-effort Chinese description for common 5-field Cron expressions so the
 * detail schedule card stays readable alongside the compact expression.
 */
export function describeCronExpression(cron: string): string | null {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) return null;
  const [min, hour, dom, month, dow] = fields as [string, string, string, string, string];

  // Every N minutes: */N * * * *
  const everyMin = /^\*\/(\d+)$/.exec(min);
  if (everyMin && hour === '*' && dom === '*' && month === '*' && (dow === '*' || dow === '?')) {
    const n = Number(everyMin[1]);
    if (n >= 1) return `每 ${n} 分钟`;
  }

  // Every N hours at fixed minute: M */N * * *
  const everyHour = /^\*\/(\d+)$/.exec(hour);
  if (/^\d+$/.test(min) && everyHour && dom === '*' && month === '*' && (dow === '*' || dow === '?')) {
    const n = Number(everyHour[1]);
    const m = Number(min);
    if (n >= 1 && m >= 0 && m <= 59) {
      return m === 0 ? `每 ${n} 小时整点` : `每 ${n} 小时（第 ${pad2(m)} 分）`;
    }
  }

  // Fixed HH:MM on daily / weekly / monthly schedules
  if (/^\d+$/.test(min) && /^\d+$/.test(hour)) {
    const m = Number(min);
    const h = Number(hour);
    if (m < 0 || m > 59 || h < 0 || h > 23) return null;
    const clock = `${pad2(h)}:${pad2(m)}`;
    if (dom === '*' && month === '*') {
      const dayLabel = formatCronDays(dow);
      if (dayLabel) return `${dayLabel} ${clock}`;
    }
    if (/^\d+$/.test(dom) && month === '*' && (dow === '*' || dow === '?')) {
      const d = Number(dom);
      if (d >= 1 && d <= 31) return `每月 ${d} 日 ${clock}`;
    }
  }

  return null;
}

/** Human-readable trigger rule plus optional compact Cron expression. */
export function routineScheduleSummary(schedule: RoutineSchedule): { label: string; cron?: string } {
  if (schedule.cron !== undefined) {
    const expr = schedule.cron.trim();
    const human = describeCronExpression(expr);
    return { label: human ?? 'Cron 定时触发', cron: expr };
  }
  return { label: frequencyText(schedule) };
}

/**
 * Human-readable local date-time for both upcoming (`nextRunAt`) and past
 * (`startedAt`) routine timestamps: `今天 09:00`, `明天 09:00`, `昨天 18:30`,
 * or `M月D日 HH:mm` (including year when outside the current year).
 */
export function formatRoutineDateTime(iso: string | undefined, now = Date.now()): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  const clock = `${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
  const dayDiff = Math.round((startOfLocalDay(date.getTime()) - startOfLocalDay(now)) / 86_400_000);
  if (dayDiff === 0) return `今天 ${clock}`;
  if (dayDiff === 1) return `明天 ${clock}`;
  if (dayDiff === 2) return `后天 ${clock}`;
  if (dayDiff === -1) return `昨天 ${clock}`;
  const nowYear = new Date(now).getFullYear();
  const yearPrefix = date.getFullYear() === nowYear ? '' : `${date.getFullYear()}年`;
  return `${yearPrefix}${date.getMonth() + 1}月${date.getDate()}日 ${clock}`;
}

/** Full local timestamp tooltip text. */
export function formatRoutineFullTime(iso: string | undefined): string {
  return iso ? formatDateTime(iso) : '—';
}

/** Concise run duration label for history entries. */
export function formatRoutineDuration(
  durationMs: number | undefined,
  status: RoutineRunStatus,
): string {
  if (status === 'running' && durationMs === undefined) return '进行中';
  if (durationMs === undefined || !Number.isFinite(durationMs)) return '—';
  const clamped = Math.max(0, Math.round(durationMs));
  if (clamped < 1000) return `${clamped}ms`;
  return formatElapsedMs(clamped);
}

/** Reverse-chronological sort of routine runs (newest `startedAt` first). */
export function sortRoutineRunsDesc(runs: readonly RoutineRunRecord[]): RoutineRunRecord[] {
  return [...runs].sort((left, right) => {
    const rightTime = Date.parse(right.startedAt);
    const leftTime = Date.parse(left.startedAt);
    if (Number.isFinite(rightTime) && Number.isFinite(leftTime) && rightTime !== leftTime) {
      return rightTime - leftTime;
    }
    return right.runId.localeCompare(left.runId);
  });
}

export interface RoutineRunStatusMeta {
  label: string;
  dotClass: string;
  badgeClass: string;
  pulse?: boolean;
}

export const ROUTINE_RUN_STATUS_VIEW: Record<RoutineRunStatus, RoutineRunStatusMeta> = {
  succeeded: {
    label: '成功',
    dotClass: 'bg-success',
    badgeClass: 'border-success/30 bg-success/10 text-success',
  },
  failed: {
    label: '失败',
    dotClass: 'bg-destructive',
    badgeClass: 'border-destructive/30 bg-destructive/10 text-destructive',
  },
  running: {
    label: '运行中',
    dotClass: 'bg-primary animate-pulse',
    badgeClass: 'border-primary/30 bg-primary/10 text-primary',
    pulse: true,
  },
  skipped: {
    label: '跳过',
    dotClass: 'bg-muted-foreground/60',
    badgeClass: 'border-border bg-surface-container text-muted-foreground',
  },
};

export const ROUTINE_TRIGGER_LABEL: Record<RoutineRunTrigger, string> = {
  schedule: '定时',
  manual: '手动',
};

export function routineErrorMessage(error: unknown, fallback = '请稍后重试。'): string {
  if (error instanceof Error && error.message.trim() !== '') return error.message;
  if (typeof error === 'string' && error.trim() !== '') return error;
  return fallback;
}
