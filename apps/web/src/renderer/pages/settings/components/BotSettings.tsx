import { useEffect, useId, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { BOT_PERMISSIONS, type AgentPermissionUpdateParams, type AgentPermissionsListResult, type BotPermission } from '@wrenyard/protocol/agent';
import { BotAvatar } from '@/renderer/components/bot-avatar';
import { QueryError } from '@/renderer/components/query-error';
import { Timestamp } from '@/renderer/components/timestamp';
import { Card, CardContent, CardHeader, CardTitle } from '@/renderer/components/ui/card';
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from '@/renderer/components/ui/empty';
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from '@/renderer/components/ui/select';
import { Skeleton } from '@/renderer/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/renderer/components/ui/table';
import { Switch } from '@/renderer/components/ui/switch';
import { agentRequest, shell } from '@/renderer/lib/desktop';
import { ConnectorsSection } from './ConnectorSettings.js';
import type { AgentBot } from '@/shell-contract';
import { agentKeys, useAgentConfigQuery, useAgentMemoryQuery } from '../../agents/queries.js';

const permissionsKey = ['agents', 'permissions'] as const;
const permissionCopy: Record<BotPermission, { label: string; description: string }> = {
  agent: { label: '后台代理', description: '委托后台代理进行调查或验证。' },
  message: { label: '跨频道/跨 Bot 发消息', description: '关闭后仍可回复当前对话。' },
};

function ProjectChoices({ selected, onChange }: { selected: string[]; onChange: (projects: string[]) => void }) {
  const catalog = useQuery({ queryKey: ['agents', 'project-catalog'], queryFn: () => shell.project.catalog() });
  if (catalog.isError) return <QueryError query={catalog} title="项目列表" />;
  if (catalog.isPending) return <Skeleton className="h-12 w-full" />;
  const ids = catalog.data.map(project => project.name).sort();
  const groups = new Map<string, string[]>();
  for (const id of ids) {
    const root = id.split('/')[0];
    if (!groups.has(root)) groups.set(root, []);
    groups.get(root)!.push(id);
  }
  return (
    <div className="max-h-56 overflow-y-auto rounded-lg border px-3 py-1 text-sm">
      {!ids.length && <p className="py-2 text-muted-foreground">暂无项目</p>}
      {[...groups].map(([root, projects]) => (
        <div key={root} className="py-1">
          {projects.map(id => {
            const covered = selected.some(parent => id.startsWith(`${parent}/`));
            return (
              <label key={id} className={`flex items-center gap-2 py-1 has-[:enabled]:cursor-pointer ${id === root ? 'font-medium' : 'pl-6'}`}>
                <input type="checkbox" aria-label={id} className="size-4 shrink-0 accent-primary" disabled={covered}
                  checked={covered || selected.includes(id)}
                  onChange={event => onChange(event.target.checked ? [...selected, id] : selected.filter(item => item !== id))} />
                <span className="break-all">{id}</span>
                {covered && <span className="shrink-0 text-xs text-muted-foreground">已覆盖</span>}
              </label>
            );
          })}
        </div>
      ))}
    </div>
  );
}

/** One picker line: name, the 主 marker and where the definition lives. */
function botOptionLabel(bot: AgentBot): string {
  const parts = [bot.name];
  if (bot.primary) parts.push('主');
  parts.push(bot.location === 'workspace' ? 'Workspace' : '本机');
  if (!bot.enabled) parts.push('已停用');
  return parts.join(' · ');
}

function ConfigSection(props: { botId: string }) {
  const config = useAgentConfigQuery(props.botId);
  const memory = useAgentMemoryQuery(props.botId);
  const files = memory.data ?? [];
  return (
    <Card>
      <CardHeader>
        <CardTitle>配置</CardTitle>
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <div className="text-xs text-muted-foreground">{config.data?.bot.directory ?? props.botId}</div>
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium">bot.json</span>
          <pre className="max-h-48 overflow-auto rounded-lg bg-muted p-3 text-xs">
            {config.isError ? '配置读取失败。' : config.data?.config ?? '…'}
          </pre>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium">IDENTITY.md</span>
          <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted p-3 text-xs">
            {config.isError ? '身份读取失败。' : config.data?.identity ?? '…'}
          </pre>
        </div>
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium">记忆</span>
          {memory.isError ? (
            <span className="text-xs text-destructive">{String(memory.error)}</span>
          ) : files.length === 0 ? (
            <span className="text-xs text-muted-foreground">
              {memory.isPending ? '正在加载记忆…' : '暂无记忆文件。'}
            </span>
          ) : (
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>文件</TableHead>
                  <TableHead>大小</TableHead>
                  <TableHead>更新</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {files.map((file) => (
                  <TableRow key={file.name}>
                    <TableCell className="font-medium">{file.name}</TableCell>
                    <TableCell className="text-muted-foreground tabular-nums">{file.size}</TableCell>
                    <TableCell className="text-muted-foreground">
                      <Timestamp value={file.updatedAt} />
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          )}
        </div>
      </CardContent>
    </Card>
  );
}

export function BotSettings(props: { focusBotId?: string | null }) {
  const cache = useQueryClient();
  const agents = useQuery({ queryKey: permissionsKey, queryFn: () => agentRequest('agent.permissions.list'), refetchInterval: 3000 });
  const save = useMutation({
    mutationFn: (params: AgentPermissionUpdateParams) => agentRequest('agent.permissions.update', params),
    onSuccess: async ({ permissions }, update) => {
      const { id } = update;
      await cache.cancelQueries({ queryKey: permissionsKey });
      cache.setQueryData<AgentPermissionsListResult>(permissionsKey, current => current && ({
        bots: current.bots.map(entry => entry.bot.id === id ? { ...entry, permissions, projects: 'projects' in update ? update.projects : entry.projects } : entry),
      }));
      void cache.invalidateQueries({ queryKey: agentKeys.config(id) });
      void cache.invalidateQueries({ queryKey: agentKeys.list });
    },
  });
  const [selectedId, setSelectedId] = useState(props.focusBotId);
  useEffect(() => { setSelectedId(props.focusBotId); }, [props.focusBotId]);
  const descriptionId = useId();
  const bots = agents.data?.bots ?? [];
  const selected = bots.find(entry => entry.bot.id === selectedId) ?? bots[0];

  if (agents.isError) return <QueryError query={agents} title="机器人" />;
  if (agents.isPending) return <Skeleton className="h-24 w-full" />;
  if (!selected) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyTitle>没有机器人</EmptyTitle>
          <EmptyDescription>
            访问 /agents 创建第一个机器人。也可以在工作区的
            {' '}
            <code>bots/&lt;id&gt;/</code>
            {' '}
            目录（多设备同步）或配置目录的
            {' '}
            <code>bots/&lt;id&gt;/</code>
            {' '}
            目录（仅本机）下放 bot.json、IDENTITY.md 和 memory/。
          </EmptyDescription>
        </EmptyHeader>
      </Empty>
    );
  }

  const id = selected.bot.id;
  const pending = save.isPending && save.variables.id === id ? save.variables : undefined;
  const projects = pending && 'projects' in pending ? pending.projects : selected.projects;
  const disabled = save.isPending || selected.permissions === null || projects === null;
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-col gap-3 @md/main:flex-row @md/main:items-center @md/main:justify-between">
        <span className="text-sm text-muted-foreground">机器人</span>
        <Select value={selected.bot.id} onValueChange={id => setSelectedId(id ?? undefined)}>
          <SelectTrigger className="w-64" aria-label="选择机器人">
            <SelectValue>
              {() => selected.project === undefined ? (
                <span className="inline-flex min-w-0 items-center gap-2">
                  <BotAvatar bot={selected.bot} size="xs" />
                  <span className="truncate">{botOptionLabel(selected.bot)}</span>
                </span>
              ) : `#${selected.project}`}
            </SelectValue>
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false}>
            <SelectGroup>
              <SelectLabel>独立 Bot</SelectLabel>
              {bots.filter(entry => entry.project === undefined).map(({ bot }) => (
                <SelectItem key={bot.id} value={bot.id}>
                  <span className="inline-flex min-w-0 items-center gap-2">
                    <BotAvatar bot={bot} size="xs" />
                    <span className="truncate">{botOptionLabel(bot)}</span>
                  </span>
                </SelectItem>
              ))}
            </SelectGroup>
            <SelectGroup>
              <SelectLabel>项目频道</SelectLabel>
              {bots.filter(entry => entry.project !== undefined).map(({ bot, project }) => (
                <SelectItem key={bot.id} value={bot.id}>#{project}</SelectItem>
              ))}
            </SelectGroup>
          </SelectContent>
        </Select>
      </div>
      {selected.project === undefined && (
        <div
          data-bot-settings-identity=""
          className="flex min-w-0 items-center gap-3 rounded-lg bg-surface-container-low px-3.5 py-3"
        >
          <BotAvatar bot={selected.bot} size="lg" />
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-sm font-semibold text-foreground">{selected.bot.name}</span>
              <span className="truncate text-xs text-muted-foreground">{`@${selected.bot.id}`}</span>
              {selected.bot.primary && (
                <span className="shrink-0 rounded-sm bg-primary/12 px-1 text-[10px] font-semibold leading-4 text-primary">
                  主
                </span>
              )}
            </div>
            {selected.bot.description && (
              <p className="truncate text-xs text-muted-foreground">{selected.bot.description}</p>
            )}
          </div>
        </div>
      )}
      <Card>
        <CardHeader>
          <CardTitle>权限</CardTitle>
        </CardHeader>
        <CardContent>
          {selected.permissions === null && <p className="pb-2 text-sm text-destructive">{selected.bot.error ?? '无法读取权限配置。'}</p>}
          <div className="divide-y divide-border">
            <fieldset className="flex min-w-0 flex-col gap-2 pb-3 text-sm" disabled={disabled}>
              <legend className="pb-2 font-medium">项目范围</legend>
              <div className="flex flex-wrap gap-x-5 gap-y-2">
                {['全部项目', '指定项目'].map((label, index) => (
                  <label key={label} className="flex items-center gap-2 has-[:enabled]:cursor-pointer">
                    <input type="radio" name={descriptionId} className="size-4 accent-primary"
                      checked={index === 0 ? projects === '*' : Array.isArray(projects)}
                      onChange={() => save.mutate({ id, projects: index === 0 ? '*' : [] })} />
                    {label}
                  </label>
                ))}
              </div>
              {Array.isArray(projects) && <ProjectChoices selected={projects} onChange={projects => save.mutate({ id, projects })} />}
            </fieldset>
            {BOT_PERMISSIONS.map(permission => {
              const checked = pending && 'permission' in pending && pending.permission === permission
                ? pending.enabled : selected.permissions?.includes(permission) ?? false;
              const description = `${descriptionId}-${permission}`;
              const copy = permissionCopy[permission];
              return (
                <div key={permission} className="flex items-center justify-between gap-3 py-3">
                  <span className="flex flex-col gap-0.5">
                    <span id={`${description}-label`} className="text-sm font-medium">{copy.label}</span>
                    <span id={description} className="text-xs text-muted-foreground">{copy.description}</span>
                  </span>
                  <Switch aria-labelledby={`${description}-label`} aria-describedby={description} checked={checked} disabled={disabled}
                    onCheckedChange={enabled => save.mutate({ id, permission, enabled })} />
                </div>
              );
            })}
          </div>
          {save.isError && save.variables.id === selected.bot.id && (
            <p role="alert" className="mt-2 text-sm text-destructive">保存失败。{save.error.message}</p>
          )}
        </CardContent>
      </Card>
      <ConnectorsSection botId={selected.bot.id} />
      {selected.project === undefined && <ConfigSection botId={selected.bot.id} />}
    </div>
  );
}
