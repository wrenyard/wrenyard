/**
 * Pure data model for the settings category directory: the ordered list the
 * secondary sidebar and the registry grouping both read. Icons stay in the
 * component layer (`SettingsToc`) so `model/` carries no React imports.
 */

export type SettingsCategoryId =
  | 'general'
  | 'notifications'
  | 'session'
  | 'models'
  | 'bot'
  | 'shortcuts'
  | 'runtime'
  | 'connection'
  | 'storage'
  | 'about';

export interface SettingsCategoryDefinition {
  id: SettingsCategoryId;
  label: string;
  /** One-line Chinese description shown under the page heading. */
  description: string;
}

/** Display order of the secondary sidebar; the registry groups follow it. */
export const SETTINGS_CATEGORIES: readonly SettingsCategoryDefinition[] = [
  { id: 'general', label: '通用', description: '颜色模式、界面缩放与动效等基础偏好。' },
  { id: 'notifications', label: '通知', description: '管理本设备的系统推送权限与提醒范围。' },
  { id: 'session', label: '会话', description: '消息发送方式与会话绑定的工作区。' },
  { id: 'models', label: '模型', description: '每个节点使用自己的本地模型环境，模型配置在各设备上独立保存并生效。' },
  { id: 'bot', label: '机器人', description: '管理机器人权限与外部连接，查看配置和记忆文件。访问 /routines 可管理例行任务。' },
  { id: 'shortcuts', label: '快捷键', description: '当前平台生效的全部快捷键；暂不支持自定义。' },
  { id: 'runtime', label: '运行环境', description: 'Daemon 状态与 Web 服务地址。' },
  { id: 'connection', label: '连接', description: '查看各节点的线路与状态，并管理此浏览器保存的自定义节点。' },
  { id: 'storage', label: '存储', description: '查看啾啾工坊数据目录在当前设备上的占用（只读）。' },
  { id: 'about', label: '关于', description: '版本与诊断信息。' },
];

// Restored settings locations for model supply open the model role settings.
const MODEL_CATEGORY_ALIASES = new Set(['supply', 'providers', 'usage', 'catalog', 'clients']);

export function isSettingsCategoryId(value: unknown): value is SettingsCategoryId {
  return typeof value === 'string' && SETTINGS_CATEGORIES.some((category) => category.id === value);
}

export function normalizeSettingsCategoryId(value: unknown): SettingsCategoryId | null {
  if (typeof value !== 'string') return null;
  if (value === 'appearance') return 'general';
  if (MODEL_CATEGORY_ALIASES.has(value)) return 'models';
  return isSettingsCategoryId(value) ? value : null;
}

export function settingsCategoryLabel(id: SettingsCategoryId): string {
  return SETTINGS_CATEGORIES.find((category) => category.id === id)?.label ?? id;
}

export function settingsCategoryDescription(id: SettingsCategoryId): string {
  return SETTINGS_CATEGORIES.find((category) => category.id === id)?.description ?? '';
}
