import type {
  PipelineCheckoutConfig,
  PipelineCommandStatus,
  PipelineNotifyPolicy,
  PipelineReviewKind,
  PipelineReviewStatus,
  PipelineRunPhase,
  PipelineRunStatus,
  PipelineRunSummary,
  PipelineSummary,
  PipelineTrigger,
  PipelineTriggerSource,
} from '@wrenyard/protocol/pipeline';
import type { StatusTone } from '@/renderer/components/status-label';
import { ownerByName } from '@/renderer/lib/node-identity';
import type { Devices } from '@/renderer/lib/offline-owner';

export type PipelineFilter = 'all' | 'running' | 'failed';

export const ACTIVE_RUN_STATUSES = new Set<PipelineRunStatus>(['queued', 'reviewing', 'running']);
export const FAILED_RUN_STATUSES = new Set<PipelineRunStatus>(['failed', 'blocked']);

export function pipelineItemKey(project: string, pipelineId: string): string {
  return `${project}:${pipelineId}`;
}

/** Format a project ID for uppercase display without changing underlying keys or sorting. */
export function formatProjectLabel(project: string): string {
  return project.toUpperCase();
}

export function isRunActive(status: PipelineRunStatus | undefined): boolean {
  return status !== undefined && ACTIVE_RUN_STATUSES.has(status);
}

export function isPipelineRunning(pipeline: PipelineSummary): boolean {
  return Boolean(pipeline.activeRunId) || isRunActive(pipeline.lastRun?.status);
}

export function isPipelineFailed(pipeline: PipelineSummary): boolean {
  return !isPipelineRunning(pipeline) && pipeline.lastRun !== undefined && FAILED_RUN_STATUSES.has(pipeline.lastRun.status);
}

/** Whether the owning device of a pipeline is currently known to be offline. */
export function isPipelineDeviceOffline(env: string, devices: Devices): boolean {
  if (!env.trim() || devices.nodes.length === 0) return false;
  const owner = ownerByName(devices.nodes, env);
  if (owner) return !owner.online;
  return devices.settled;
}

export type PipelineVisualState = PipelineRunStatus | 'disabled' | 'offline' | 'idle';

export function pipelineVisualState(pipeline: PipelineSummary, offline: boolean): PipelineVisualState {
  if (offline) return 'offline';
  if (isPipelineRunning(pipeline)) {
    const lastStatus = pipeline.lastRun?.status;
    if (
      lastStatus &&
      isRunActive(lastStatus) &&
      (!pipeline.activeRunId || pipeline.lastRun?.runId === pipeline.activeRunId)
    ) {
      return lastStatus;
    }
    return 'running';
  }
  if (!pipeline.enabled) return 'disabled';
  switch (pipeline.lastRun?.status) {
    case 'failed':
      return 'failed';
    case 'blocked':
      return 'blocked';
    case 'succeeded':
      return 'succeeded';
    case 'skipped':
      return 'skipped';
    case 'cancelled':
      return 'cancelled';
    default:
      return 'idle';
  }
}

export function pipelineStateTone(state: PipelineVisualState): StatusTone {
  switch (state) {
    case 'queued': return 'warning';
    case 'reviewing':
    case 'running': return 'running';
    case 'succeeded': return 'active';
    case 'failed':
    case 'blocked': return 'danger';
    case 'skipped':
    case 'cancelled':
    case 'disabled':
    case 'offline': return 'muted';
    case 'idle': return 'idle';
  }
}

export function pipelineStateLabel(state: PipelineVisualState): string {
  switch (state) {
    case 'queued': return '排队中';
    case 'reviewing': return '审查中';
    case 'running': return '运行中';
    case 'succeeded': return '正常';
    case 'failed': return '最近失败';
    case 'blocked': return '审查阻断';
    case 'skipped': return '已跳过';
    case 'cancelled': return '已停止';
    case 'disabled': return '已停用';
    case 'offline': return '设备离线';
    case 'idle': return '待命';
  }
}

export function matchesPipelineFilter(pipeline: PipelineSummary, filter: PipelineFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'running') return isPipelineRunning(pipeline);
  return isPipelineFailed(pipeline);
}

export interface ProjectPipelineGroup {
  project: string;
  pipelines: PipelineSummary[];
}

export function groupPipelinesByProject(
  pipelines: readonly PipelineSummary[],
  filter: PipelineFilter = 'all',
): ProjectPipelineGroup[] {
  const byProject = new Map<string, PipelineSummary[]>();
  for (const pipeline of pipelines) {
    if (!matchesPipelineFilter(pipeline, filter)) continue;
    const list = byProject.get(pipeline.project) ?? [];
    list.push(pipeline);
    byProject.set(pipeline.project, list);
  }
  return [...byProject.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([project, items]) => ({
      project,
      pipelines: [...items].sort((a, b) => a.config.name.localeCompare(b.config.name) || a.config.id.localeCompare(b.config.id)),
    }));
}

export interface AutomationNavStatus {
  runningCount: number;
  failedCount: number;
  dot: 'running' | 'failed' | null;
  description?: string;
}

/** Minimal status indicator for the desktop icon rail and mobile tab bar. */
export function automationNavStatus(pipelines: readonly PipelineSummary[] | undefined): AutomationNavStatus {
  if (!pipelines?.length) return { runningCount: 0, failedCount: 0, dot: null };
  let runningCount = 0;
  let failedCount = 0;
  for (const pipeline of pipelines) {
    if (isPipelineRunning(pipeline)) runningCount += 1;
    else if (isPipelineFailed(pipeline)) failedCount += 1;
  }
  if (runningCount > 0) {
    return {
      runningCount,
      failedCount,
      dot: 'running',
      description: failedCount > 0
        ? `${runningCount} 条管线运行中，${failedCount} 条最近失败`
        : `${runningCount} 条管线运行中`,
    };
  }
  if (failedCount > 0) {
    return {
      runningCount,
      failedCount,
      dot: 'failed',
      description: `${failedCount} 条管线最近失败`,
    };
  }
  return { runningCount: 0, failedCount: 0, dot: null };
}

const WEEKDAY_LABELS: Record<string, string> = {
  mon: '周一',
  tue: '周二',
  wed: '周三',
  thu: '周四',
  fri: '周五',
  sat: '周六',
  sun: '周日',
};

/** Compact trigger badge shown in the left pipeline list. */
export function formatTriggerShort(trigger: PipelineTrigger): string {
  if (trigger.kind === 'branch_change') return `分支 · ${trigger.branch}`;
  if (trigger.kind === 'schedule') {
    if (trigger.cron) return `定时 · ${trigger.cron}`;
    const times = trigger.at?.length ? trigger.at.join(', ') : '';
    return times ? `定时 · ${times}` : '定时';
  }
  return '手动';
}

/** Human-readable readonly trigger description shown in the right detail summary. */
export function formatTriggerDetail(trigger: PipelineTrigger): string {
  if (trigger.kind === 'branch_change') {
    const rewrite = trigger.on_rewrite === 'ignore' ? '强制重写忽略' : '强制重写继续执行';
    return `监听本地分支 ${trigger.branch}（${rewrite}）`;
  }
  if (trigger.kind === 'schedule') {
    if (trigger.cron) return `定时计划 · Cron (${trigger.cron})`;
    const times = trigger.at?.join('、') ?? '—';
    const days = trigger.days?.length
      ? `（${trigger.days.map(day => WEEKDAY_LABELS[day.toLowerCase()] ?? day).join('、')}）`
      : '（每天）';
    return `定时计划 · ${times}${days}`;
  }
  return '仅手动触发';
}

export function formatReviewKinds(kinds: readonly PipelineReviewKind[]): string {
  if (!kinds.length) return '未启用';
  return kinds.map(kind => (kind === 'security' ? '安全审查' : '隐私审查')).join('、');
}

export function formatNotifyPolicy(policy: PipelineNotifyPolicy): string {
  switch (policy) {
    case 'failure': return '仅失败/阻断通知';
    case 'always': return '每次执行均通知';
    case 'none': return '关闭通知';
  }
}

export function formatCheckoutConfig(checkout: PipelineCheckoutConfig | undefined): string {
  if (checkout === undefined) return '主工作区原地执行';
  if (checkout === true) return '隔离 Worktree（默认分支）';
  if ('ref' in checkout) return `隔离 Worktree · ref ${checkout.ref}`;
  return `隔离 Worktree · 分支 ${checkout.branch}`;
}

export function formatRunPhase(phase: PipelineRunPhase | undefined): string | undefined {
  switch (phase) {
    case 'project_queue': return '项目队列等待';
    case 'waiting_worktree': return '等待工作区';
    case 'preparing': return '准备工作区';
    case 'releasing': return '释放工作区';
    default: return undefined;
  }
}

export function formatCommandStatus(status: PipelineCommandStatus | undefined): string | undefined {
  switch (status) {
    case 'succeeded': return '命令成功';
    case 'failed': return '命令失败';
    case 'cancelled': return '命令已停止';
    case 'skipped': return '命令已跳过';
    default: return undefined;
  }
}

export function formatRunStatus(status: PipelineRunStatus): { label: string; tone: StatusTone } {
  switch (status) {
    case 'queued': return { label: '排队中', tone: 'warning' };
    case 'reviewing': return { label: '审查中', tone: 'running' };
    case 'running': return { label: '运行中', tone: 'running' };
    case 'succeeded': return { label: '成功', tone: 'success' };
    case 'failed': return { label: '失败', tone: 'danger' };
    case 'blocked': return { label: '审查阻断', tone: 'danger' };
    case 'cancelled': return { label: '已停止', tone: 'muted' };
    case 'skipped': return { label: '已跳过', tone: 'muted' };
  }
}

export function formatTriggerSource(source: PipelineTriggerSource): string {
  switch (source) {
    case 'router': return '路由交付';
    case 'watch': return '分支监听';
    case 'startup': return '启动对账';
    case 'schedule': return '定时触发';
    case 'manual': return '手动触发';
    case 'coalesce': return '合并补跑';
  }
}

export function formatReviewStatus(status: PipelineReviewStatus): { label: string; tone: StatusTone } {
  switch (status) {
    case 'passed': return { label: '审查通过', tone: 'success' };
    case 'blocked': return { label: '审查阻断', tone: 'danger' };
    case 'failed': return { label: '审查失败', tone: 'danger' };
    case 'skipped': return { label: '已跳过审查', tone: 'muted' };
  }
}

export function formatShaRange(run: Pick<PipelineRunSummary, 'fromSha' | 'toSha' | 'branch'>): string | undefined {
  const from = run.fromSha?.slice(0, 7);
  const to = run.toSha?.slice(0, 7);
  if (from && to && from !== to) return `${from}..${to}`;
  if (to) return to;
  if (run.branch) return run.branch;
  return undefined;
}
