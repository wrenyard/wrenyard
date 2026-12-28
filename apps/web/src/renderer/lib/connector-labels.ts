import type { ConnectorMember, ConnectorRecord, ConnectorStatus } from '@wrenyard/protocol/agent';
import type { ExternalChatType } from '@wrenyard/protocol/channel';
import type { StatusTone } from '../components/status-label';

const PLATFORM_LABELS: Readonly<Record<string, string>> = {
  telegram: 'Telegram',
  wecom: '企业微信',
  slack: 'Slack',
  discord: 'Discord',
  mock: '模拟平台',
};

const PLATFORM_SUMMARIES: Readonly<Record<string, string>> = {
  telegram: '通过 Telegram Bot 接入私聊与群聊消息',
  wecom: '通过企业微信智能机器人长连接收发消息',
  slack: '通过 Slack 应用接入工作区消息',
  discord: '通过 Discord Bot 接入频道与私信消息',
};

const PLATFORM_CREDENTIAL_GUIDES: Readonly<Record<string, readonly string[]>> = {
  telegram: [
    '在 Telegram 中搜索并打开 @BotFather，发送 /newbot 并按提示创建机器人。',
    '复制 @BotFather 返回的 HTTP API Token，粘贴到下方「Bot Token」输入框。',
    '如需使用自建代理或私有 Bot API 服务，可展开选填「API 地址」；留空默认直连官方地址。',
  ],
  wecom: [
    '打开企业微信管理后台，创建支持长连接的智能机器人或打开已有机器人详情页。',
    '在机器人凭据区域复制「Bot ID」与「Secret」，分别粘贴到下方输入框。',
    '建议先点击「测试连接」验证凭据可用，再按需配置允许唤醒机器人的成员白名单。',
  ],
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

export function platformSummary(platform: string): string {
  return PLATFORM_SUMMARIES[platform] ?? '通过外部平台凭据与本机机器人建立连接';
}

/** Concise 1–3 step instructions explaining where to obtain platform credentials. */
export function connectorCredentialGuide(platform: string): readonly string[] {
  return PLATFORM_CREDENTIAL_GUIDES[platform] ?? [
    '在对应平台的开发者或管理后台创建机器人，并获取所需的接入凭据。',
    '将凭据粘贴到下方输入框，点击「测试连接」验证通过后保存。',
  ];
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

/**
 * Format the safe masked badge text for a configured credential in edit mode.
 * Reads only `credentialsConfigured` and `credentialsHint` — never raw credentials.
 */
export function connectorCredentialBadge(
  connector: Pick<ConnectorRecord, 'credentialsConfigured' | 'credentialsHint'> | undefined,
  fieldKey: string,
): { configured: boolean; text: string } {
  if (!connector || connector.credentialsConfigured[fieldKey] !== true) {
    return { configured: false, text: '未配置' };
  }
  const rawHint = connector.credentialsHint?.[fieldKey]?.trim();
  // Only accept canonical daemon-masked hints (`••••` + up to 4 chars) to guarantee no plaintext ever surfaces.
  if (rawHint && rawHint.startsWith('••••') && Array.from(rawHint).length <= 8) {
    return { configured: true, text: `已配置（${rawHint}）` };
  }
  return { configured: true, text: '已配置' };
}

/** Compact member authorization summary shown on connector cards. */
export function connectorMembersSummary(members: readonly ConnectorMember[]): string {
  if (members.length === 0) return '不限成员';
  if (members.length <= 2) {
    return members.map(member => `${member.displayName} (${member.id})`).join('、');
  }
  const preview = members.slice(0, 2).map(member => member.displayName).join('、');
  return `仅限 ${members.length} 人（${preview} 等）`;
}

export function externalChatTypeLabel(chatType: ExternalChatType): string {
  return chatType === 'group' ? '群聊' : '单聊';
}
