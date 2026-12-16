import type { ConnectorStatus } from '@wrenyard/protocol/agent';
import type { ExternalChatType } from '@wrenyard/protocol/channel';
import type { StatusTone } from '../components/status-label';

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  telegram: 'Telegram',
  wecom: '企业微信',
  mock: '模拟平台',
};

const STATUS_VIEWS: Readonly<Record<ConnectorStatus, { label: string; tone: StatusTone }>> = {
  connected: { label: '已连接', tone: 'active' },
  connecting: { label: '连接中', tone: 'running' },
  disconnected: { label: '已断开', tone: 'danger' },
  error: { label: '连接异常', tone: 'danger' },
};

/** One credential field of a platform: where it lives in `credentials`, and how the form asks for it. */
export interface ConnectorCredentialField {
  key: string;
  label: string;
  /** Secrets go into a password box; an address is shown as typed. */
  secret: boolean;
  /** A new connector cannot be saved without it. */
  required: boolean;
  hint?: string;
}

/** The platforms the settings form offers, in order, with the credentials each adapter reads. */
const PLATFORM_CREDENTIALS: Readonly<Record<string, readonly ConnectorCredentialField[]>> = {
  telegram: [
    { key: 'token', label: 'Bot Token', secret: true, required: true },
    { key: 'apiBaseUrl', label: 'API 地址', secret: false, required: false, hint: '可选，默认连接 Telegram 官方地址。' },
  ],
  wecom: [
    { key: 'botId', label: 'Bot ID', secret: true, required: true },
    { key: 'secret', label: 'Secret', secret: true, required: true },
  ],
};

export function platformLabel(platform: string): string {
  return PLATFORM_LABELS[platform] ?? platform;
}

export function connectorStatusView(status: ConnectorStatus): { label: string; tone: StatusTone } {
  return STATUS_VIEWS[status] ?? { label: status, tone: 'muted' };
}

/** The status line of one connector: the account it is connected as, or why it is not connected. */
export function connectorStatusLine(status: ConnectorStatus, reason?: string, account?: string): string {
  const label = connectorStatusView(status).label;
  if (status === 'connected') return account ? `${label} · ${account}` : label;
  return reason ? `${label}：${reason}` : label;
}

/** The platforms a new connector can use, in form order. */
export function connectorPlatforms(): readonly string[] {
  return Object.keys(PLATFORM_CREDENTIALS);
}

/** The credential fields of one platform; an unknown platform has none to fill in. */
export function connectorCredentialFields(platform: string): readonly ConnectorCredentialField[] {
  return PLATFORM_CREDENTIALS[platform] ?? [];
}

export function credentialFieldLabel(platform: string, key: string): string {
  return connectorCredentialFields(platform).find(field => field.key === key)?.label ?? key;
}

export function externalChatTypeLabel(chatType: ExternalChatType): string {
  return chatType === 'group' ? '群聊' : '单聊';
}
