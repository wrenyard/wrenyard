import { useQuery } from '@tanstack/react-query';
import {
  Bell,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  FileText,
  Pencil,
  Plug,
  Server,
  Shield,
  Trash2,
  TriangleAlert,
} from 'lucide-react';
import { useEffect, useId, useState } from 'react';
import { cn } from 'cn';
import {
  BOT_PERMISSIONS,
  type BotPermission,
  type ConnectorRecord,
} from '@wrenyard/protocol/agent';
import { BotAvatar } from '@/renderer/components/bot-avatar';
import { DIALOG_CONFIRM_CLASS } from '@/renderer/components/dialog-size';
import { QueryError } from '@/renderer/components/query-error';
import { Timestamp } from '@/renderer/components/timestamp';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/renderer/components/ui/alert-dialog';
import { Badge } from '@/renderer/components/ui/badge';
import { Button } from '@/renderer/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@/renderer/components/ui/collapsible';
import { Skeleton } from '@/renderer/components/ui/skeleton';
import { Switch } from '@/renderer/components/ui/switch';
import { shell } from '@/renderer/lib/desktop';
import { formatBytes } from '@/renderer/lib/format';
import { nodeKey as transportNodeKey } from '@/renderer/lib/node-identity';
import type { NodeState } from '@/renderer/lib/node-transport';
import { useNodes } from '@/renderer/lib/queries';
import { closeSidePanel, pushSidePanel } from '@/renderer/lib/side-panel';
import type { AgentBot, Routine } from '@/shell-contract';
import {
  useAgentConfigQuery,
  useAgentPermissionsQuery,
  useAgentsQuery,
  useDeleteAgentMutation,
  useRoutinesQuery,
  useUpdateAgentMutation,
  useUpdateAgentPermissionMutation,
} from '../agents/queries';
import { BotConnectorEditorPage } from './BotConnectorEditorPage';
import { BotConnectorsListPage } from './BotConnectorsListPage';
import { BotRoutinesStack } from './BotRoutinesStack';
import { EditBotDialog } from './EditBotDialog';
import { useConnectorsQuery } from './connector-shared';

const PERMISSION_COPY: Record<BotPermission, { label: string; description: string }> = {
  agent: { label: '后台代理', description: '委托后台代理进行调查或验证。' },
  message: { label: '跨频道/跨 Bot 发消息', description: '关闭后仍可回复当前对话。' },
};

/** Summarize one bot's external connector status for the profile entry row. */
export function connectorsSummaryLabel(connectors: readonly ConnectorRecord[], botId: string): string {
  const mine = connectors.filter((connector) => connector.botId === botId);
  if (mine.length === 0) return '未连接';
  const connected = mine.filter((connector) => connector.status === 'connected').length;
  if (connected > 0) return `已连接 ${connected} 个`;
  return `已配置 ${mine.length} 个`;
}

export interface BotRuntimeEnvEntry {
  nodeKey?: string;
  nodeName: string;
  online: boolean;
  isSelf: boolean;
}

/** Resolve the bot's runtime environment node(s) from aggregated `agent.list`, connectors, and live transport state. */
export function botRuntimeEnvs(
  bot: AgentBot | undefined,
  botId: string,
  connectors: readonly ConnectorRecord[],
  nodes: readonly NodeState[],
): BotRuntimeEnvEntry[] {
  const byKey = new Map<string, BotRuntimeEnvEntry>();
  const add = (entry: { nodeKey?: string; nodeName?: string; isSelf?: boolean }) => {
    const matchedNode = entry.nodeKey
      ? nodes.find((node) => transportNodeKey(node) === entry.nodeKey)
      : entry.nodeName
        ? nodes.find((node) => node.name.toLowerCase() === entry.nodeName!.toLowerCase())
        : undefined;
    const resolvedName = entry.nodeName?.trim() || matchedNode?.name?.trim();
    if (!resolvedName) return;
    const resolvedKey = entry.nodeKey ?? (matchedNode ? transportNodeKey(matchedNode) : undefined);
    const dedupeKey = resolvedKey ?? resolvedName.toLowerCase();
    if (byKey.has(dedupeKey)) return;
    byKey.set(dedupeKey, {
      nodeKey: resolvedKey,
      nodeName: resolvedName,
      online: matchedNode ? matchedNode.online : true,
      isSelf: entry.isSelf ?? matchedNode?.isSelf ?? false,
    });
  };

  if (bot?.runtimeNodes && bot.runtimeNodes.length > 0) {
    for (const runtimeNode of bot.runtimeNodes) {
      add({ nodeKey: runtimeNode.nodeKey, nodeName: runtimeNode.nodeName, isSelf: runtimeNode.isSelf });
    }
  } else if (bot?.nodeName || bot?.nodeKey) {
    add({ nodeKey: bot.nodeKey, nodeName: bot.nodeName });
  }

  for (const connector of connectors) {
    if (connector.botId !== botId) continue;
    if (connector.nodeName || connector.nodeKey) {
      add({ nodeKey: connector.nodeKey, nodeName: connector.nodeName });
    }
  }

  if (byKey.size === 0) {
    const primaryOnline = nodes.find((node) => node.online);
    if (primaryOnline) {
      add({ nodeKey: transportNodeKey(primaryOnline), nodeName: primaryOnline.name, isSelf: primaryOnline.isSelf });
    }
  }

  return [...byKey.values()];
}

/** Summarize one bot's routines for the profile entry row. */
export function routinesSummaryLabel(routines: readonly Routine[], botId: string): string {
  const mine = routines.filter((routine) => routine.botId === botId);
  if (mine.length === 0) return '暂无';
  const active = mine.filter((routine) => routine.state === 'active').length;
  if (active > 0) return `运行中 ${active} 项`;
  return `已暂停 ${mine.length} 项`;
}

function ProjectScopeChoices({
  selected,
  disabled,
  onChange,
}: {
  selected: string[];
  disabled?: boolean;
  onChange: (projects: string[]) => void;
}) {
  const catalog = useQuery({
    queryKey: ['agents', 'project-catalog'],
    queryFn: () => (shell?.project ? shell.project.catalog() : Promise.resolve([])),
    retry: false,
  });
  if (catalog.isError) return <QueryError query={catalog} title="项目列表" />;
  if (catalog.isPending) return <Skeleton className="h-12 w-full" />;
  const ids = catalog.data.map((project) => project.name).sort();
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const root = id.split('/')[0]!;
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(id);
  }
  return (
    <div className="max-h-48 min-w-0 max-w-full overflow-x-hidden overflow-y-auto rounded-lg border border-border/70 bg-surface-canvas px-3 py-1 text-sm">
      {ids.length === 0 && <p className="py-2 text-xs text-muted-foreground">暂无项目</p>}
      {[...groups].map(([root, projects]) => (
        <div key={root} className="min-w-0 py-0.5">
          {projects.map((id) => {
            const covered = selected.some((parent) => id.startsWith(`${parent}/`));
            return (
              <label
                key={id}
                className={cn(
                  'flex min-w-0 items-center gap-2 py-1 has-[:enabled]:cursor-pointer',
                  id === root ? 'font-medium' : 'pl-6',
                )}
              >
                <input
                  type="checkbox"
                  aria-label={id}
                  className="size-4 shrink-0 accent-primary"
                  disabled={disabled || covered}
                  checked={covered || selected.includes(id)}
                  onChange={(event) =>
                    onChange(
                      event.target.checked
                        ? [...selected, id]
                        : selected.filter((item) => item !== id),
                    )
                  }
                />
                <span className="min-w-0 flex-1 break-all wrap-anywhere text-xs">{id}</span>
                {covered && <span className="shrink-0 text-[11px] text-muted-foreground">已覆盖</span>}
              </label>
            );
          })}
        </div>
      ))}
    </div>
  );
}

type LocalSubView =
  | { kind: 'profile' }
  | { kind: 'connectors' }
  | { kind: 'connector-editor'; connector?: ConnectorRecord; initialPlatform?: string }
  | { kind: 'routines' };

export interface BotProfilePanelProps {
  botId: string;
  botName?: string;
  /** Optional bot snapshot already loaded by the workspace shell. */
  bot?: AgentBot;
  /** Explicit flag when the caller already knows this bot is a built-in project channel system bot. */
  isBuiltInProjectBot?: boolean;
  /** True when hosted inside SidePanel so drill-downs push onto the SidePanel stack. */
  inSidePanel?: boolean;
  /** Workspace generation used when pushing SidePanel drill-down entries. */
  generation?: number;
  /** Optional override invoked when clicking External Connectors. */
  onOpenConnectors?: () => void;
  /** Optional override invoked when clicking Routines. */
  onOpenRoutines?: () => void;
  /** Optional callback when conversational create/edit routine wants to prefill the bot's DM draft. */
  onPrefillDraft?: (text: string) => void;
  /** Called immediately after `agent.delete` succeeds so the caller can return to the bot list. */
  onDeleted?: (botId: string) => void;
}

/**
 * Dedicated Bot Profile management page (desktop right-side panel / mobile
 * full-screen secondary page).
 *
 * Layout:
 * 1. Centered identity header (80px geometric avatar, pill Edit button, centered
 *    display name & optional one-line description — strictly no raw bot ID or share controls)
 * 2. Core capability list (External Connectors, Routines, per-bot Notifications switch)
 * 3. Collapsible Advanced & Permissions section (project scope, agent/message switches,
 *    read-only memory file listing)
 * 4. Bottom Danger Zone (standalone red Delete button with AlertDialog secondary
 *    confirmation, disabled with explicit explanation for built-in project channel bots)
 */
export function BotProfilePanel({
  botId,
  botName,
  bot: propBot,
  isBuiltInProjectBot = false,
  inSidePanel = false,
  generation = 0,
  onOpenConnectors,
  onOpenRoutines,
  onPrefillDraft,
  onDeleted,
}: BotProfilePanelProps) {
  const agents = useAgentsQuery(true);
  const config = useAgentConfigQuery(botId);
  const permissions = useAgentPermissionsQuery(true);
  const connectorsQuery = useConnectorsQuery();
  const routinesQuery = useRoutinesQuery();
  const nodes = useNodes();

  const updateNotification = useUpdateAgentMutation();
  const updatePermission = useUpdateAgentPermissionMutation();
  const deleteAgent = useDeleteAgentMutation();

  const [editOpen, setEditOpen] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [deleteDialogOpen, setDeleteDialogOpen] = useState(false);
  const [subView, setSubView] = useState<LocalSubView>({ kind: 'profile' });
  const [localBotOverride, setLocalBotOverride] = useState<AgentBot | undefined>(undefined);

  const scopeGroupId = useId();
  const notifLabelId = useId();
  const notifDescId = useId();

  useEffect(() => {
    setSubView({ kind: 'profile' });
    setEditOpen(false);
    setAdvancedOpen(false);
    setDeleteDialogOpen(false);
    setLocalBotOverride(undefined);
    updateNotification.reset();
    deleteAgent.reset();
  }, [botId]);

  const listBot = agents.data?.bots.find((entry) => entry.id === botId);
  const bot = listBot
    ?? config.data?.bot
    ?? (localBotOverride?.id === botId ? localBotOverride : undefined)
    ?? propBot;

  const displayName = bot?.name ?? botName ?? '机器人';
  const description = bot?.description?.trim() ?? '';
  const memory = config.data?.memory ?? [];

  const permissionEntry = permissions.data?.bots.find((entry) => entry.bot.id === botId);
  const isProtectedProjectBot = Boolean(isBuiltInProjectBot || permissionEntry?.project !== undefined);

  const connectorsSummary = connectorsQuery.isSuccess
    ? connectorsSummaryLabel(connectorsQuery.data.connectors, botId)
    : '未连接';
  const routinesSummary = routinesQuery.isSuccess
    ? routinesSummaryLabel(routinesQuery.data.routines, botId)
    : '暂无';
  const runtimeEnvs = botRuntimeEnvs(
    bot,
    botId,
    connectorsQuery.data?.connectors ?? [],
    nodes,
  );

  const pendingNotifications =
    updateNotification.isPending && updateNotification.variables?.id === botId
      ? updateNotification.variables.notifications
      : undefined;
  const notificationsChecked = pendingNotifications ?? bot?.notifications ?? true;

  const pendingPermission =
    updatePermission.isPending && updatePermission.variables?.id === botId
      ? updatePermission.variables
      : undefined;
  const projectScope =
    pendingPermission && 'projects' in pendingPermission
      ? pendingPermission.projects
      : permissionEntry?.projects ?? null;
  const permissionDisabled =
    updatePermission.isPending
    || permissionEntry === undefined
    || permissionEntry.permissions === null
    || projectScope === null;

  const openConnectors = () => {
    if (onOpenConnectors) {
      onOpenConnectors();
      return;
    }
    if (inSidePanel) {
      pushSidePanel({ view: 'bot-connectors', botId, botName: displayName, generation });
      return;
    }
    setSubView({ kind: 'connectors' });
  };

  const openRoutines = () => {
    if (onOpenRoutines) {
      onOpenRoutines();
      return;
    }
    if (inSidePanel) {
      pushSidePanel({ view: 'bot-routines', botId, botName: displayName, generation });
      return;
    }
    setSubView({ kind: 'routines' });
  };

  const handleToggleNotifications = (checked: boolean) => {
    if (!bot || updateNotification.isPending) return;
    updateNotification.mutate(
      { id: botId, notifications: checked },
      {
        onSuccess: (result) => {
          setLocalBotOverride(result.bot);
        },
      },
    );
  };

  const handleConfirmDelete = async () => {
    if (isProtectedProjectBot || deleteAgent.isPending) return;
    try {
      await deleteAgent.mutateAsync(botId);
      setDeleteDialogOpen(false);
      if (onDeleted) {
        onDeleted(botId);
      } else if (inSidePanel) {
        closeSidePanel();
      }
    } catch {
      // Error is surfaced inside the confirmation dialog via `deleteAgent.isError`.
    }
  };

  // Standalone sub-views when rendered outside SidePanel (e.g. direct component tests).
  if (!inSidePanel && subView.kind === 'connectors') {
    return (
      <BotConnectorsListPage
        botId={botId}
        botName={displayName}
        onBack={() => setSubView({ kind: 'profile' })}
        onAdd={(initialPlatform) => setSubView({ kind: 'connector-editor', initialPlatform })}
        onEdit={(connector) => setSubView({ kind: 'connector-editor', connector })}
      />
    );
  }

  if (!inSidePanel && subView.kind === 'connector-editor') {
    return (
      <BotConnectorEditorPage
        botId={botId}
        connector={subView.connector}
        initialPlatform={subView.initialPlatform}
        onBack={() => setSubView({ kind: 'connectors' })}
      />
    );
  }

  if (!inSidePanel && subView.kind === 'routines') {
    return (
      <BotRoutinesStack
        botId={botId}
        botName={displayName}
        onBack={() => setSubView({ kind: 'profile' })}
        onPrefillDraft={onPrefillDraft ? (text) => {
          setSubView({ kind: 'profile' });
          onPrefillDraft(text);
        } : undefined}
      />
    );
  }

  return (
    <div data-bot-profile="" className="mx-auto flex w-full min-w-0 max-w-xl flex-col gap-5 overflow-x-hidden p-5">
      {/* Section 1: Centered identity header */}
      <section
        data-bot-profile-header=""
        className="flex w-full min-w-0 flex-col items-center px-2 pt-2 pb-1 text-center"
      >
        <BotAvatar
          bot={{ id: botId, name: displayName, avatar: bot?.avatar, primary: bot?.primary }}
          size="xl"
          className="size-20 rounded-2xl"
          label={displayName}
        />
        <Button
          type="button"
          variant="outline"
          size="xs"
          data-bot-profile-edit=""
          disabled={!bot}
          className="mt-3 rounded-full px-3"
          onClick={() => setEditOpen(true)}
        >
          <Pencil className="size-3" aria-hidden="true" />
          编辑
        </Button>
        <h2
          data-bot-profile-name=""
          className="mt-2.5 w-full min-w-0 break-words wrap-anywhere text-lg font-semibold tracking-tight text-foreground"
        >
          {displayName}
        </h2>
        {description !== '' && (
          <p
            data-bot-profile-description=""
            className="mt-1 w-full min-w-0 max-w-md break-words wrap-anywhere text-sm leading-relaxed text-muted-foreground"
          >
            {description}
          </p>
        )}
        {!bot && agents.isPending && <Skeleton className="mt-2 h-4 w-32" />}
      </section>

      {bot && (!bot.enabled || bot.warning) && (
        <div
          role="status"
          className="flex min-w-0 items-start gap-2 rounded-lg border border-border/70 bg-surface-container-low px-3 py-2 text-xs text-muted-foreground"
        >
          <TriangleAlert className="mt-0.5 size-3.5 shrink-0 text-warning" aria-hidden="true" />
          <div className="min-w-0 flex-1 space-y-0.5">
            {!bot.enabled && <p>该机器人当前已停用，仅可查看历史对话。</p>}
            {bot.warning && <p className="break-words wrap-anywhere">{bot.warning}</p>}
          </div>
        </div>
      )}

      {/* Section 2: Core capability grouped list */}
      <section
        aria-label="核心能力"
        data-bot-profile-capabilities=""
        className="min-w-0 overflow-hidden rounded-xl border border-border/70 bg-surface-container-low/50 divide-y divide-border/50"
      >
        {runtimeEnvs.length > 0 && (
          <div
            data-profile-entry="runtime-env"
            className="flex min-h-12 min-w-0 items-center justify-between gap-3 px-4 py-3"
          >
            <div className="flex min-w-0 items-center gap-3">
              <Server className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium text-foreground">运行环境</span>
                <span className="text-xs text-muted-foreground">
                  {bot?.location === 'device'
                    ? '仅运行于该设备'
                    : runtimeEnvs.length > 1
                      ? `已在 ${runtimeEnvs.length} 台在线设备就绪`
                      : runtimeEnvs[0]!.isSelf
                        ? '当前本机节点'
                        : '远端在线节点'}
                </span>
              </div>
            </div>
            <div
              data-profile-runtime-env=""
              className="flex min-w-0 max-w-[58%] flex-wrap items-center justify-end gap-1.5"
            >
              {runtimeEnvs.map((entry) => (
                <Badge
                  key={entry.nodeKey ?? entry.nodeName}
                  variant="secondary"
                  data-runtime-node={entry.nodeName}
                  className="inline-flex min-w-0 max-w-full items-center gap-1.5 font-normal text-xs"
                >
                  <span
                    className={cn(
                      'size-1.5 shrink-0 rounded-full',
                      entry.online ? 'bg-emerald-500' : 'bg-muted-foreground/50',
                    )}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 truncate">{entry.nodeName}</span>
                  {entry.isSelf && <span className="shrink-0 text-[10px] text-muted-foreground">本机</span>}
                </Badge>
              ))}
            </div>
          </div>
        )}

        <button
          type="button"
          data-profile-entry="connectors"
          onClick={openConnectors}
          className="flex min-h-12 w-full min-w-0 items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-container/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
        >
          <Plug className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">外部连接</span>
          <span
            data-profile-summary="connectors"
            className="shrink-0 text-xs text-muted-foreground"
          >
            {connectorsSummary}
          </span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>

        <button
          type="button"
          data-profile-entry="routines"
          onClick={openRoutines}
          className="flex min-h-12 w-full min-w-0 items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-surface-container/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
        >
          <CalendarClock className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate text-sm font-medium text-foreground">例行任务</span>
          <span
            data-profile-summary="routines"
            className="shrink-0 text-xs text-muted-foreground"
          >
            {routinesSummary}
          </span>
          <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
        </button>

        <div
          data-profile-entry="notifications"
          className="flex min-h-12 min-w-0 items-center gap-3 px-4 py-3"
        >
          <Bell className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <span id={notifLabelId} className="text-sm font-medium text-foreground">
              消息通知
            </span>
            <span id={notifDescId} className="break-words text-xs text-muted-foreground">
              接收该机器人的主动提醒与推送
            </span>
          </div>
          <Switch
            className="shrink-0"
            aria-labelledby={notifLabelId}
            aria-describedby={notifDescId}
            checked={notificationsChecked}
            disabled={!bot || updateNotification.isPending}
            onCheckedChange={handleToggleNotifications}
          />
        </div>
      </section>

      {updateNotification.isError && (
        <p role="alert" className="-mt-3 min-w-0 break-words wrap-anywhere px-1 text-xs text-destructive">
          更新消息通知设置失败：{updateNotification.error instanceof Error ? updateNotification.error.message : '请稍后重试'}
        </p>
      )}

      {/* Section 3: Collapsible Advanced & Permissions */}
      <Collapsible
        open={advancedOpen}
        onOpenChange={setAdvancedOpen}
        data-bot-profile-advanced=""
        className="min-w-0 overflow-hidden rounded-xl border border-border/60 bg-surface-container-low/30"
      >
        <CollapsibleTrigger
          type="button"
          data-advanced-trigger=""
          className="flex min-h-11 w-full min-w-0 items-center gap-2.5 px-4 py-2.5 text-left transition-colors hover:bg-surface-container/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-primary/40"
        >
          <Shield className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
          <span className="min-w-0 flex-1 text-xs font-medium text-muted-foreground">
            高级与权限
          </span>
          <ChevronDown
            className={cn(
              'size-4 shrink-0 text-muted-foreground transition-transform',
              advancedOpen && 'rotate-180',
            )}
            aria-hidden="true"
          />
        </CollapsibleTrigger>

        <CollapsibleContent data-advanced-content="" className="min-w-0">
          <div className="flex min-w-0 flex-col gap-4 border-t border-border/50 px-4 py-4">
            {/* Project scope & agent / message permission switches */}
            <div className="flex min-w-0 flex-col divide-y divide-border/50">
              {permissions.isPending ? (
                <Skeleton className="h-16 w-full" />
              ) : permissions.isError ? (
                <p className="text-xs text-muted-foreground">权限配置暂不可用。</p>
              ) : (
                <>
                  {permissionEntry?.permissions === null && (
                    <p className="min-w-0 break-words wrap-anywhere pb-2 text-xs text-destructive">
                      {permissionEntry.bot.error ?? '无法读取权限配置。'}
                    </p>
                  )}

                  <fieldset
                    className="flex w-full min-w-0 flex-col gap-2 pb-3 text-sm"
                    disabled={permissionDisabled}
                  >
                    <legend className="pb-1.5 text-xs font-medium text-muted-foreground">
                      项目范围
                    </legend>
                    <div className="flex flex-wrap gap-x-5 gap-y-2 text-sm">
                      {(['全部项目', '指定项目'] as const).map((label, index) => (
                        <label
                          key={label}
                          className="flex items-center gap-2 has-[:enabled]:cursor-pointer"
                        >
                          <input
                            type="radio"
                            name={scopeGroupId}
                            className="size-4 accent-primary"
                            checked={index === 0 ? projectScope === '*' : Array.isArray(projectScope)}
                            onChange={() =>
                              updatePermission.mutate({
                                id: botId,
                                projects: index === 0 ? '*' : [],
                              })
                            }
                          />
                          {label}
                        </label>
                      ))}
                    </div>
                    {Array.isArray(projectScope) && (
                      <ProjectScopeChoices
                        selected={projectScope}
                        disabled={permissionDisabled}
                        onChange={(next) => updatePermission.mutate({ id: botId, projects: next })}
                      />
                    )}
                  </fieldset>

                  {BOT_PERMISSIONS.map((permission) => {
                    const checked =
                      pendingPermission && 'permission' in pendingPermission && pendingPermission.permission === permission
                        ? pendingPermission.enabled
                        : permissionEntry?.permissions?.includes(permission) ?? false;
                    const descId = `${scopeGroupId}-${permission}`;
                    const copy = PERMISSION_COPY[permission];
                    return (
                      <div
                        key={permission}
                        className="flex min-w-0 items-center justify-between gap-3 py-3"
                      >
                        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <span id={`${descId}-label`} className="text-sm font-medium text-foreground">
                            {copy.label}
                          </span>
                          <span id={descId} className="break-words text-xs text-muted-foreground">
                            {copy.description}
                          </span>
                        </span>
                        <Switch
                          className="shrink-0"
                          aria-labelledby={`${descId}-label`}
                          aria-describedby={descId}
                          checked={checked}
                          disabled={permissionDisabled}
                          onCheckedChange={(enabled) =>
                            updatePermission.mutate({ id: botId, permission, enabled })
                          }
                        />
                      </div>
                    );
                  })}

                  {updatePermission.isError && updatePermission.variables?.id === botId && (
                    <p role="alert" className="min-w-0 break-words wrap-anywhere pt-2 text-xs text-destructive">
                      保存权限失败：{updatePermission.error instanceof Error ? updatePermission.error.message : '请稍后重试'}
                    </p>
                  )}
                </>
              )}
            </div>

            {/* Read-only memory file listing */}
            <div className="min-w-0 space-y-2 border-t border-border/50 pt-3">
              <h3 className="text-xs font-medium text-muted-foreground">
                记忆文件{memory.length > 0 ? `（${memory.length}）` : ''}
              </h3>
              {config.isPending ? (
                <Skeleton className="h-10 w-full" />
              ) : memory.length === 0 ? (
                <p className="text-xs text-muted-foreground">暂无记忆文件。</p>
              ) : (
                <ul
                  data-bot-memory-list=""
                  className="min-w-0 overflow-hidden divide-y divide-border/50 rounded-lg border border-border/60 bg-surface-canvas/70"
                >
                  {memory.map((file) => (
                    <li key={file.name} className="flex min-w-0 items-center gap-2.5 px-3 py-2 text-sm">
                      <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span title={file.name} className="min-w-0 flex-1 truncate font-medium text-foreground">
                        {file.name}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        {formatBytes(file.size)}
                      </span>
                      <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                        <Timestamp value={file.updatedAt} />
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </CollapsibleContent>
      </Collapsible>

      {/* Section 4: Bottom Danger Zone */}
      <section data-bot-danger-zone="" className="flex min-w-0 flex-col gap-2 pt-2">
        <Button
          type="button"
          variant="destructive"
          data-bot-delete-trigger=""
          disabled={isProtectedProjectBot || deleteAgent.isPending}
          className="w-full"
          onClick={() => {
            if (isProtectedProjectBot) return;
            deleteAgent.reset();
            setDeleteDialogOpen(true);
          }}
        >
          <Trash2 className="size-4" aria-hidden="true" />
          删除机器人
        </Button>

        {isProtectedProjectBot && (
          <p
            data-protected-bot-notice=""
            className="min-w-0 break-words text-center text-xs text-muted-foreground"
          >
            项目频道内置系统机器人由系统自动管理，不支持删除。
          </p>
        )}
      </section>

      {bot && (
        <EditBotDialog
          bot={bot}
          open={editOpen}
          onOpenChange={setEditOpen}
          onSaved={(updated) => setLocalBotOverride(updated)}
        />
      )}

      <AlertDialog
        open={deleteDialogOpen}
        onOpenChange={(open) => {
          if (!deleteAgent.isPending) setDeleteDialogOpen(open);
        }}
      >
        <AlertDialogContent size="sm" className={DIALOG_CONFIRM_CLASS}>
          <AlertDialogHeader>
            <AlertDialogTitle>删除「{displayName}」？</AlertDialogTitle>
            <AlertDialogDescription>
              此操作不可撤销。确认后将彻底移除该机器人的配置、记忆文件、本机例行任务与外部连接（含本机凭据）。
            </AlertDialogDescription>
          </AlertDialogHeader>
          {deleteAgent.isError && (
            <p role="alert" className="text-xs text-destructive">
              删除失败：{deleteAgent.error instanceof Error ? deleteAgent.error.message : '请稍后重试'}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={deleteAgent.isPending}>取消</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={deleteAgent.isPending}
              onClick={() => { void handleConfirmDelete(); }}
            >
              {deleteAgent.isPending ? '正在删除…' : '确认删除'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
