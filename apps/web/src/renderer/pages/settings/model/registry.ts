import {
  APPEARANCE_ZOOM_OPTIONS,
  SESSION_SEND_KEY_OPTIONS,
  type PreferenceId,
} from '@/shell-contract';
import type { SettingsCategoryId } from './categories.js';

/**
 * Stable string keys for the custom (upper-layer) setting controls. The registry
 * stays pure data; `components/custom-controls.ts` maps these keys to the actual
 * React components.
 */
export type CustomControlKey =
  | 'aboutDiagnostics'
  | 'aboutWrenyardVersion'
  | 'botAlerts'
  | 'connectionNodes'
  | 'connectionCustom'
  | 'daemon'
  | 'endpoint'
  | 'service'
  | 'workspace';

export type SettingControl =
  | { kind: 'notifications' }
  | { kind: 'enum'; options: ReadonlyArray<{ value: string; label: string }>; presentation?: 'select' | 'toggle' }
  | { kind: 'custom'; render: CustomControlKey };

/**
 * How a setting reads and writes. `preference` rows use the browser
 * preference bridge; `custom` rows manage their own state; `readonly` rows are
 * display-only. A row with `default` and a writable source shows the modified
 * marker and the reset action.
 */
export type SettingSource =
  | { kind: 'preference'; preference: PreferenceId }
  | { kind: 'custom' }
  | { kind: 'readonly' };

export interface SettingDefinition<T = unknown> {
  id: string;
  category: SettingsCategoryId;
  title: string;
  description?: string;
  keywords?: string[];
  control: SettingControl;
  default?: T;
  readonly?: boolean;
  source: SettingSource;
}

const custom = (render: CustomControlKey): SettingControl => ({ kind: 'custom', render });

const GENERAL_CATEGORY: SettingDefinition[] = [
  {
    id: 'appearance.colorMode',
    category: 'general',
    title: '颜色模式',
    description: '选择浅色、深色，或跟随系统设置。',
    keywords: ['外观', '颜色模式', 'color', 'dark', '深色', '浅色', 'light', 'system', '跟随系统'],
    control: {
      kind: 'enum',
      presentation: 'toggle',
      options: [
        { value: 'system', label: '跟随系统' },
        { value: 'light', label: '浅色' },
        { value: 'dark', label: '深色' },
      ],
    },
    default: 'system',
    source: { kind: 'preference', preference: 'appearance.colorMode' },
  },
  {
    id: 'appearance.zoom',
    category: 'general',
    title: '界面缩放',
    description: '缩放界面并保存到此浏览器。',
    keywords: ['外观', '缩放', 'zoom', '界面', '大小'],
    control: {
      kind: 'enum',
      options: APPEARANCE_ZOOM_OPTIONS.map((option) => ({ value: String(option.value), label: option.label })),
    },
    default: 100,
    source: { kind: 'preference', preference: 'appearance.zoom' },
  },
  {
    id: 'appearance.motion',
    category: 'general',
    title: '动效',
    description: '选择跟随系统或减少动效。',
    keywords: ['外观', '动效', 'motion', '动画', '减少'],
    control: {
      kind: 'enum',
      presentation: 'toggle',
      options: [
        { value: 'system', label: '跟随系统' },
        { value: 'reduce', label: '减少' },
      ],
    },
    default: 'system',
    source: { kind: 'preference', preference: 'appearance.motion' },
  },
];

const NOTIFICATIONS_CATEGORY: SettingDefinition[] = [
  {
    id: 'notifications.enabled',
    category: 'notifications',
    title: '开启系统通知',
    description: '在此设备接收选定事件的系统通知。',
    keywords: ['通知', 'notification', '提示'],
    control: { kind: 'notifications' },
    default: false,
    source: { kind: 'preference', preference: 'notifications.enabled' },
  },
  {
    id: 'notifications.botAlerts',
    category: 'notifications',
    title: 'Bot 主动提醒与巡检告警',
    description: '仅在 Bot 主动发起告警或巡检发现异常时推送，正常巡检保持静默。',
    keywords: ['应用推送', 'Web', 'iOS', '企微', '企业微信', 'WeCom', 'Telegram', 'Bark', '外部连接器'],
    control: custom('botAlerts'),
    source: { kind: 'custom' },
  },
];

const SESSION_CATEGORY: SettingDefinition[] = [
  {
    id: 'session.sendKey',
    category: 'session',
    title: '发送消息',
    description: '选择发送消息的按键。',
    keywords: ['发送', 'send', '回车', 'Enter', '快捷键'],
    control: {
      kind: 'enum',
      presentation: 'toggle',
      options: SESSION_SEND_KEY_OPTIONS.map((option) => ({ ...option })),
    },
    default: 'enter',
    source: { kind: 'preference', preference: 'session.sendKey' },
  },
  {
    id: 'session.workspace',
    category: 'session',
    title: '工作区',
    description: '会话绑定此目录；由 daemon 在空闲时切换，无需重启。',
    keywords: ['工作区', 'workspace', '目录', '路径'],
    control: custom('workspace'),
    // The workspace control is no longer unconditionally read-only: it owns its
    // own draft/save/pending state and only becomes read-only when the snapshot
    // reports the environment as the source.
    source: { kind: 'custom' },
  },
];

const RUNTIME_CATEGORY: SettingDefinition[] = [
  {
    id: 'runtime.daemon',
    category: 'runtime',
    title: 'Daemon',
    description: '查看当前连接的 Daemon 状态。',
    keywords: ['daemon', '服务连接', '连接状态'],
    control: custom('daemon'),
    readonly: true,
    source: { kind: 'readonly' },
  },
  {
    id: 'runtime.service',
    category: 'runtime',
    title: '服务连接',
    description: '查看当前连接的 Wrenyard 服务。',
    keywords: ['服务', 'service', '连接'],
    control: custom('service'),
    readonly: true,
    source: { kind: 'readonly' },
  },
  {
    id: 'runtime.endpoint',
    category: 'runtime',
    title: 'Web 地址',
    description: '当前连接的 Web 服务地址。',
    keywords: ['endpoint', '地址', 'URL'],
    control: custom('endpoint'),
    readonly: true,
    source: { kind: 'readonly' },
  },
];

const CONNECTION_CATEGORY: SettingDefinition[] = [
  {
    id: 'connection.nodes',
    category: 'connection',
    title: '节点',
    keywords: ['节点', '设备', '线路', '自组网', '转发', '地址', '版本', '延迟', 'node', 'device', 'route', 'mesh', 'address', 'version', 'latency'],
    control: custom('connectionNodes'),
    readonly: true,
    source: { kind: 'readonly' },
  },
  {
    id: 'connection.custom',
    category: 'connection',
    title: '自定义节点',
    keywords: ['自定义', '节点', '设备', '直连', '令牌', 'token', 'node', 'device', 'custom', 'direct'],
    control: custom('connectionCustom'),
    source: { kind: 'custom' },
  },
];

const ABOUT_CATEGORY: SettingDefinition[] = [
  {
    id: 'about.wrenyardVersion',
    category: 'about',
    title: 'Wrenyard',
    keywords: ['版本', 'version', 'wrenyard'],
    control: custom('aboutWrenyardVersion'),
    readonly: true,
    source: { kind: 'readonly' },
  },
  {
    id: 'about.diagnostics',
    category: 'about',
    title: '诊断信息',
    description: '把版本、平台与 Daemon 状态复制为一段文本，便于反馈问题。',
    keywords: ['诊断', 'diagnostic', '复制'],
    control: custom('aboutDiagnostics'),
    readonly: true,
    source: { kind: 'readonly' },
  },
];

/** Every declarative setting, in display order inside each category. */
export const SETTINGS_REGISTRY: readonly SettingDefinition[] = [
  ...GENERAL_CATEGORY,
  ...NOTIFICATIONS_CATEGORY,
  ...SESSION_CATEGORY,
  ...RUNTIME_CATEGORY,
  ...CONNECTION_CATEGORY,
  ...ABOUT_CATEGORY,
];

export function settingsForCategory(category: SettingsCategoryId): readonly SettingDefinition[] {
  return SETTINGS_REGISTRY.filter((definition) => definition.category === category);
}

/** All keyword-bearing text for one definition, for search haystacks. */
export function settingSearchFields(definition: SettingDefinition): {
  id: string;
  title: string;
  description?: string;
  keywords?: string[];
} {
  return {
    id: definition.id,
    title: definition.title,
    ...(definition.description !== undefined ? { description: definition.description } : {}),
    ...(definition.keywords !== undefined ? { keywords: definition.keywords } : {}),
  };
}
