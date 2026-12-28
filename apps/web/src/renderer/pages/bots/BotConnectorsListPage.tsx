import { ArrowLeft, ChevronRight, Plus, Server, ShieldAlert } from 'lucide-react';
import { cn } from 'cn';
import type { ConnectorRecord } from '@wrenyard/protocol/agent';
import { Page, PageActions, PageContent, PageHeader, PageTitle } from '@/renderer/components/page';
import { PlatformIcon } from '@/renderer/components/platform-icon';
import { QueryError } from '@/renderer/components/query-error';
import { StatusLabel } from '@/renderer/components/status-label';
import { Badge } from '@/renderer/components/ui/badge';
import { Button } from '@/renderer/components/ui/button';
import { Switch } from '@/renderer/components/ui/switch';
import { nodeKey as transportNodeKey } from '@/renderer/lib/node-identity';
import { useNodes } from '@/renderer/lib/queries';
import {
  connectorCredentialBadge,
  connectorCredentialFields,
  connectorMembersSummary,
  connectorPlatforms,
  connectorStatusLine,
  connectorStatusView,
  credentialFieldLabel,
  platformLabel,
  platformSummary,
} from '@/renderer/lib/connector-labels';
import {
  ConnectorSecurityBanner,
  connectorErrorMessage,
  useConnectorMutations,
  useConnectorsQuery,
} from './connector-shared';

function credentialsSummaryText(connector: ConnectorRecord): string {
  const configuredEntries = Object.entries(connector.credentialsConfigured);
  const fields = connectorCredentialFields(connector.platform);
  if (configuredEntries.length === 0 && fields.length === 0) return '无需额外凭据';
  const keys = fields.length > 0
    ? fields.map(field => field.key).filter(key => connector.credentialsConfigured[key] === true || fields.find(f => f.key === key)?.required)
    : configuredEntries.map(([key]) => key);
  if (keys.length === 0) return '未配置';
  return keys
    .map(key => `${credentialFieldLabel(connector.platform, key)} ${connectorCredentialBadge(connector, key).text}`)
    .join('、');
}

export interface ConnectorListContentProps {
  botId: string;
  onAdd: (initialPlatform?: string) => void;
  onEdit: (connector: ConnectorRecord) => void;
  className?: string;
}

/**
 * Shared external connector list body used by both `BotConnectorsListPage`
 * and the settings `ConnectorsSection`.
 */
export function ConnectorListContent({ botId, onAdd, onEdit, className }: ConnectorListContentProps) {
  const list = useConnectorsQuery();
  const { toggle } = useConnectorMutations();
  const nodes = useNodes();
  const connectors = (list.data?.connectors ?? []).filter(connector => connector.botId === botId);

  return (
    <div className={cn('flex flex-col gap-3', className)}>
      <ConnectorSecurityBanner />

      {list.isError && <QueryError query={list} title="外部连接" />}
      {list.isPending && <p className="text-sm text-muted-foreground">正在加载外部连接…</p>}

      {list.isSuccess && connectors.length === 0 && (
        <div
          data-empty-connectors=""
          className="flex flex-col gap-3 rounded-lg border border-dashed border-border/80 bg-surface-container-low/60 p-4"
        >
          <div className="flex flex-col gap-1">
            <p className="text-sm font-medium text-foreground">还没有外部连接</p>
            <p className="text-xs text-muted-foreground">选择一个平台按向导填写本机凭据，即可将外部消息接入此机器人。</p>
          </div>
          <div className="grid grid-cols-1 gap-2.5 @md/main:grid-cols-2">
            {connectorPlatforms().map(platform => (
              <button
                key={platform}
                type="button"
                data-quick-platform={platform}
                onClick={() => onAdd(platform)}
                className="group flex items-center gap-3 rounded-lg border border-border/70 bg-card p-3 text-left transition-colors hover:border-primary/40 hover:bg-surface-container-low focus-visible:outline-none focus-visible:ring-3 focus-visible:ring-ring/30"
              >
                <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-surface-container-low">
                  <PlatformIcon platform={platform} size="lg" variant="brand" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-sm font-medium text-foreground">{platformLabel(platform)}</span>
                  <span className="line-clamp-2 text-xs text-muted-foreground">{platformSummary(platform)}</span>
                </span>
                <ChevronRight
                  className="size-4 shrink-0 text-muted-foreground transition-transform group-hover:translate-x-0.5 group-hover:text-foreground"
                  aria-hidden="true"
                />
              </button>
            ))}
          </div>
        </div>
      )}

      {connectors.length > 0 && (
        <div className="flex flex-col gap-2.5">
          {connectors.map(connector => {
            const status = connectorStatusView(connector.status);
            const toggling = toggle.isPending
              && toggle.variables.id === connector.id
              && (toggle.variables.nodeKey ?? '') === (connector.nodeKey ?? '');
            const enabled = toggling ? toggle.variables.enabled : connector.enabled;
            const platformName = platformLabel(connector.platform);
            const hostNode = connector.nodeKey
              ? nodes.find(node => transportNodeKey(node) === connector.nodeKey)
              : connector.nodeName
                ? nodes.find(node => node.name.toLowerCase() === connector.nodeName!.toLowerCase())
                : undefined;
            const hostLabel = connector.nodeName ?? hostNode?.name;
            const isSelfNode = hostNode?.isSelf === true;
            const cardKey = connector.nodeKey ? `${connector.nodeKey}:${connector.id}` : connector.id;

            return (
              <div
                key={cardKey}
                data-connector-id={connector.id}
                data-connector-node={hostLabel}
                data-connector-node-key={connector.nodeKey}
                className="flex flex-col gap-2.5 rounded-lg border border-border/70 bg-card p-3.5 transition-colors hover:border-border"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-3">
                    <span className="inline-flex size-10 shrink-0 items-center justify-center rounded-lg border border-border/60 bg-surface-container-low">
                      <PlatformIcon platform={connector.platform} size="lg" variant="brand" />
                    </span>
                    <div className="flex min-w-0 flex-col gap-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="truncate text-sm font-medium text-foreground">{platformName}</span>
                        {hostLabel && (
                          <Badge
                            variant="outline"
                            data-connector-device=""
                            className="inline-flex max-w-full items-center gap-1 px-1.5 py-0 text-[11px] font-normal text-muted-foreground"
                          >
                            <Server className="size-3 shrink-0" aria-hidden="true" />
                            <span className="truncate">{hostLabel}</span>
                            {isSelfNode && <span className="text-[10px] opacity-80">本机</span>}
                          </Badge>
                        )}
                      </div>
                      <p role="status" className="text-xs">
                        <StatusLabel tone={status.tone} label={connectorStatusLine(connector.status, connector.reason, connector.account)} />
                      </p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Switch
                      size="sm"
                      aria-label={`启用 ${platformName} 连接`}
                      checked={enabled}
                      disabled={toggle.isPending}
                      onCheckedChange={checked => toggle.mutate({
                        id: connector.id,
                        enabled: checked,
                        ...(connector.nodeKey ? { nodeKey: connector.nodeKey } : {}),
                      })}
                    />
                    <Button type="button" variant="ghost" size="xs" onClick={() => onEdit(connector)}>
                      编辑
                      <ChevronRight className="size-3.5" aria-hidden="true" />
                    </Button>
                  </div>
                </div>

                <div
                  data-connector-config-preview=""
                  className="grid grid-cols-1 gap-1.5 rounded-md border border-border/50 bg-surface-container-low/60 px-3 py-2 text-xs text-muted-foreground"
                >
                  {hostLabel && (
                    <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                      <span className="shrink-0 font-medium text-foreground/80">所属设备：</span>
                      <span className="min-w-0 break-all text-foreground">
                        {hostLabel}
                        {isSelfNode ? '（本机）' : ''}
                      </span>
                    </div>
                  )}
                  {connector.account && (
                    <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                      <span className="shrink-0 font-medium text-foreground/80">接入账号：</span>
                      <span className="min-w-0 break-all text-foreground">{connector.account}</span>
                    </div>
                  )}
                  <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                    <span className="shrink-0 font-medium text-foreground/80">凭据：</span>
                    <span className="min-w-0 break-words">{credentialsSummaryText(connector)}</span>
                  </div>
                  <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5">
                    <span className="shrink-0 font-medium text-foreground/80">成员授权：</span>
                    <span className="min-w-0 break-words">{connectorMembersSummary(connector.members)}</span>
                  </div>
                </div>

                {connector.lastRejectedMemberId && (
                  <div
                    data-rejected-member-notice=""
                    className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-warning/35 bg-warning/8 px-2.5 py-1.5 text-xs"
                  >
                    <span className="flex min-w-0 items-center gap-1.5 text-foreground">
                      <ShieldAlert className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                      <span>最近拦截未授权成员：</span>
                      <code className="rounded bg-background/80 px-1 py-0.5 font-mono text-[11px] text-foreground">
                        {connector.lastRejectedMemberId}
                      </code>
                    </span>
                    <Button type="button" variant="ghost" size="xs" onClick={() => onEdit(connector)}>
                      去加入白名单
                    </Button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {toggle.isError && (
        <p role="alert" className="text-xs text-destructive">
          更新启用状态失败。{connectorErrorMessage(toggle.error, '请稍后重试。')}
        </p>
      )}
    </div>
  );
}

export interface BotConnectorsListPageProps {
  botId: string;
  /** Optional display name of the bot shown alongside the page title. */
  botName?: string;
  /** Return to the parent bot profile page. */
  onBack?: () => void;
  /** Open the wizard to add a connector, optionally preselecting a platform. */
  onAdd: (initialPlatform?: string) => void;
  /** Open the wizard to edit an existing connector. */
  onEdit: (connector: ConnectorRecord) => void;
  className?: string;
}

/**
 * Level 3 page under Bot Profile: lists device-local external connectors bound
 * to a single bot with live status, native enable switches, and quick-add empty state.
 */
export function BotConnectorsListPage({
  botId,
  botName,
  onBack,
  onAdd,
  onEdit,
  className,
}: BotConnectorsListPageProps) {
  return (
    <Page data-page="bot-connectors-list" className={className}>
      <PageHeader>
        {onBack && (
          <Button type="button" variant="ghost" size="icon-sm" aria-label="返回" onClick={onBack}>
            <ArrowLeft className="size-4" aria-hidden="true" />
          </Button>
        )}
        <PageTitle>
          <span>外部连接</span>
          {botName && <span className="truncate text-xs font-normal text-muted-foreground">· {botName}</span>}
        </PageTitle>
        <PageActions>
          <Button type="button" size="sm" onClick={() => onAdd()}>
            <Plus className="size-3.5" aria-hidden="true" />
            添加连接
          </Button>
        </PageActions>
      </PageHeader>
      <PageContent>
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4">
          <ConnectorListContent botId={botId} onAdd={onAdd} onEdit={onEdit} />
        </div>
      </PageContent>
    </Page>
  );
}
