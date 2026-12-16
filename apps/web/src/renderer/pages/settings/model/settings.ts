import type { StatusTone } from '@/renderer/components/status-label';
import type {
  DaemonProcessState,
  WebPreferences,
  PreferenceId,
  ServiceSnapshot,
  WorkspaceConfigurationSnapshot,
} from '@/shell-contract';
import { readPreferenceValue, writePreferenceValue } from '@/shell-contract';

/**
 * Pure model for the Settings page. Every helper here is framework-free: no
 * React, no DOM and no window access. The UI components translate the neutral
 * results into product copy (see `describe.ts`) and render them.
 */

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/* ------------------------------------------------------------------ */
/* Local service                                                       */
/* ------------------------------------------------------------------ */

export function formatServiceDuration(uptimeMs: number | undefined): string {
  if (uptimeMs === undefined) return '已连接';
  const totalMinutes = Math.max(0, Math.floor(uptimeMs / 60_000));
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `已连接 · 已运行 ${days} 天 ${hours} 小时`;
  if (hours > 0) return `已连接 · 已运行 ${hours} 小时 ${minutes} 分钟`;
  return `已连接 · 已运行 ${minutes} 分钟`;
}

/** Human description of the local service row. */
export function serviceDescription(service: Pick<ServiceSnapshot, 'status' | 'uptimeMs'>): string {
  if (service.status === 'unresponsive') {
    return 'Daemon 已连接，但暂未响应；正在运行的操作可能仍在继续。';
  }
  return service.status === 'connected'
    ? formatServiceDuration(service.uptimeMs)
    : '未能连接 Wrenyard 服务';
}

export function serviceTone(status: ServiceSnapshot['status']): StatusTone {
  if (status === 'connected') return 'active';
  if (status === 'unresponsive') return 'warning';
  return 'muted';
}

/* ------------------------------------------------------------------ */
/* Daemon lifecycle                                                    */
/* ------------------------------------------------------------------ */

export function daemonStateTone(state: DaemonProcessState): StatusTone {
  if (state === 'running') return 'running';
  if (state === 'starting') return 'idle';
  if (state === 'unresponsive') return 'warning';
  if (state === 'failed') return 'danger';
  return 'muted';
}

/* ------------------------------------------------------------------ */
/* Workspace                                                           */
/* ------------------------------------------------------------------ */

export function isWorkspaceReadOnly(workspace: WorkspaceConfigurationSnapshot): boolean {
  return workspace.source === 'environment';
}

/** Note under the workspace input; explains the binding source and its owner. */
export function workspaceNote(workspace: WorkspaceConfigurationSnapshot): string {
  if (isWorkspaceReadOnly(workspace)) {
    return '由环境变量 WRENYARD_WORKSPACE 提供；路径只读，如需修改请调整启动环境。';
  }
  return workspace.status === 'configured' ? '已绑定' : workspace.message ?? '尚未配置工作区。';
}

/** Save action for an editable (non-environment) workspace root. */
export const WORKSPACE_SAVE_LABEL = '保存并切换';

/** Button label while the daemon applies an idle-only workspace switch. */
export const WORKSPACE_SAVING_LABEL = '正在切换…';

/** Inline note shown while a workspace switch is in flight. */
export const WORKSPACE_SWITCHING_NOTE = '正在让 daemon 切换工作区，完成后会话会重新绑定…';

/** Fallback error when a workspace switch fails for a reason without a message. */
export const WORKSPACE_SWITCH_FAILED_MESSAGE = '切换工作区失败，请重试';

/**
 * Error text for a refused or failed workspace switch. The daemon reports a
 * busy/invalid/shutting-down/pinned reason verbatim, so it is shown as-is; the
 * fallback only covers a failure without a message.
 */
export function workspaceSwitchErrorMessage(cause: unknown): string {
  return errorMessage(cause) || WORKSPACE_SWITCH_FAILED_MESSAGE;
}

/* ------------------------------------------------------------------ */
/* Browser preference bindings                                         */
/* ------------------------------------------------------------------ */

export function readPreference(preferences: WebPreferences, id: PreferenceId): unknown {
  return readPreferenceValue(preferences, id);
}

/**
 * Apply a preference optimistically until the browser returns its snapshot.
 */
export function applyLocalPreference(
  preferences: WebPreferences,
  id: PreferenceId,
  value: unknown,
): WebPreferences {
  return writePreferenceValue(preferences, id, value);
}
