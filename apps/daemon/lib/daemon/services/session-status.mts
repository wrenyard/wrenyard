import type { SessionSummary } from '@wrenyard/protocol/session';

export const ERROR_KIND_LABEL: Record<string, string> = {
  rate_limited: '限流',
  quota_exhausted: '额度耗尽',
  auth_failed: '认证失败',
  auth: '认证失败',
  model_unavailable: '模型不可用',
  network: '连接错误',
  server: '服务端错误',
  invalid_request: '非法请求',
  context_overflow: '上下文超限',
  protocol: '协议错误',
  interrupted: '输出中断',
  aborted: '已取消',
};

const ERROR_MESSAGE_MAX = 80;

function truncate(text: string, max: number): string {
  const chars = [...text];
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : text;
}

function pad2(value: number): string {
  return value.toString().padStart(2, '0');
}

export function errorTooltip(lastTurn: NonNullable<SessionSummary['lastTurn']>): string {
  const label = lastTurn.errorKind === undefined
    ? '出错'
    : (ERROR_KIND_LABEL[lastTurn.errorKind] ?? '出错');
  let tooltip = label;
  const message = lastTurn.errorMessage?.split('\n', 1)[0]?.trim() ?? '';
  if (message !== '') tooltip += `：${truncate(message, ERROR_MESSAGE_MAX)}`;
  if (lastTurn.retryAt !== undefined) {
    const retry = Date.parse(lastTurn.retryAt);
    if (Number.isFinite(retry) && retry > Date.now()) {
      const at = new Date(retry);
      tooltip += ` · 约 ${pad2(at.getHours())}:${pad2(at.getMinutes())} 可重试`;
    }
  }
  return tooltip;
}
