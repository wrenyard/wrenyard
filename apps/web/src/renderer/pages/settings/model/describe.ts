import type {
  DaemonProcessState,
  StorageUsageSnapshot,
} from '@/shell-contract';

/* Central product copy and status mappings for the Settings page. */

export const PAGE_TITLE = '设置';
export const PAGE_DESCRIPTION = '管理工作环境';
export const REFRESH_LABEL = '刷新状态';

/* ------------------------------------------------------------------ */
/* Settings editor chrome                                              */
/* ------------------------------------------------------------------ */

export const SEARCH_PLACEHOLDER = '搜索设置';
export const SEARCH_RESULT_SUFFIX = ' 项';
export const SEARCH_EMPTY_TITLE = '没有匹配的设置';
export const SEARCH_EMPTY_DESCRIPTION = '试试更短的关键词，或清除筛选条件。';
export const SEARCH_FILTER_MODIFIED = '@modified';
export const SEARCH_FILTER_ID_PREFIX = '@id:';
export const SEARCH_FILTER_MODIFIED_LABEL = '只看已修改';
export const SEARCH_FILTER_ID_LABEL = '按设置 ID 定位';
export const SETTING_RESET_LABEL = '重置为默认';
export const SETTING_COPY_ID_LABEL = '复制设置 ID';
export const SETTING_COPY_JSON_LABEL = '复制为 JSON';

/* Shortcuts */
export const SHORTCUTS_COMMAND_LABEL = '命令';
export const SHORTCUTS_KEYS_LABEL = '快捷键';
export const SHORTCUTS_SCOPE_LABEL = '生效范围';
export const SHORTCUTS_EMPTY = '没有匹配的快捷键';

/* Runtime and workspace */
export const DAEMON_STATE_LABEL: Record<DaemonProcessState, string> = {
  starting: '启动中',
  running: '运行中',
  unresponsive: '暂未响应',
  stopped: '已停止',
  failed: '启动失败',
  unavailable: '不可用',
};

export const SERVICE_CONNECTED_LABEL = '已连接';
export const SERVICE_UNRESPONSIVE_LABEL = '暂未响应';
export const SERVICE_UNAVAILABLE_LABEL = '不可用';
export const RUNTIME_ENDPOINT_COPY_LABEL = '复制 Web 地址';

/* About */
export const ABOUT_WRENYARD_LABEL = 'Wrenyard';
export const ABOUT_DIAGNOSTIC_COPY_LABEL = '复制诊断信息';

/* ------------------------------------------------------------------ */
/* Storage (存储)                                                      */
/* ------------------------------------------------------------------ */

/** One category id from the daemon usage snapshot; kept in sync by structure. */
export type StorageCategoryId = NonNullable<StorageUsageSnapshot['result']>['categories'][number]['id'];

export const STORAGE_DEVICE_PREFIX = '统计设备：';
export const STORAGE_DEVICE_NOTE = '由当前连接的 daemon 在其所在设备上统计。';
export const STORAGE_TOTAL_PREFIX = '啾啾工坊占用';
export const STORAGE_REFRESH_LABEL = '刷新';
export const STORAGE_SCANNING_LABEL = '扫描中…';
export const STORAGE_SCAN_STATUS = '正在扫描…';
export const STORAGE_SCANNED_AT_PREFIX = '统计于 ';
export const STORAGE_FAILED_PREFIX = '扫描失败：';
export const STORAGE_REFRESH_FAILED_PREFIX = '刷新失败：';
export const STORAGE_UNAVAILABLE_TITLE = '存储占用不可用';
export const STORAGE_UNREADABLE_NOTE_PREFIX = '有 ';
export const STORAGE_UNREADABLE_NOTE_SUFFIX = ' 项因权限或读取错误未计入，总量仅为可读部分。';
export const STORAGE_CATEGORY_UNREADABLE_SUFFIX = ' 项无法读取';
export const STORAGE_ROOT_STATE_LABEL = '状态目录';
export const STORAGE_ROOT_CONFIG_LABEL = '配置目录';
export const STORAGE_SCOPE_NOTE =
  '统计范围：状态目录与配置目录内的文件大小合计。不跟随符号链接或目录联接，硬链接只计一次；不包含工作区文档与项目仓库。';

export const STORAGE_CATEGORY_LABELS: Record<StorageCategoryId, string> = {
  sessions: '会话记录',
  records: '活动记录数据库',
  files: '附件与产物',
  worktrees: '工作树',
  logs: '日志',
  clients: '客户端状态与缓存',
  legacy: '历史数据',
  other: '其他（配置等）',
};

export const STORAGE_CATEGORY_DOT_CLASS: Record<StorageCategoryId, string> = {
  sessions: 'bg-blue-600',
  records: 'bg-violet-500',
  files: 'bg-cyan-400',
  worktrees: 'bg-emerald-500',
  logs: 'bg-rose-500',
  clients: 'bg-amber-400',
  legacy: 'bg-orange-500',
  other: 'bg-zinc-400',
};

/** Readable platform name for the device line; unknown platforms pass through. */
export function storagePlatformLabel(platform: string): string {
  if (platform === 'darwin') return 'macOS';
  if (platform === 'win32') return 'Windows';
  if (platform === 'linux') return 'Linux';
  return platform;
}
