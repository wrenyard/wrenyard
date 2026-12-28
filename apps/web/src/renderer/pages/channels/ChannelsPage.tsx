import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ActionSheet } from '../../app/mobile/ActionSheet';
import { useShellLayout } from '../../lib/layout';
import { Hash, Info, MessageCircle, Users } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { Page, PageContent, PageHeader, PageTitle } from '../../components/page';
import { PlatformIcon } from '../../components/platform-icon';
import { externalChatTypeLabel, platformLabel } from '../../lib/connector-labels';
import { shell } from '../../lib/desktop';
import { openSidePanel } from '../../lib/side-panel';
import type { Workspace } from '@/renderer/app/useWorkspace';
import { channelMembers } from './ChannelComposer';
import { WorkspaceConversation } from './ChannelConversation';
import { Avatar } from './Avatar';

export function selectedChannel(workspace: Workspace) {
  if (workspace.location?.page !== 'channel') return undefined;
  return workspace.channels.data?.channels.find(entry => entry.id === workspace.selectedId);
}

export function ChannelsPage({ workspace, actions }: { workspace: Workspace; actions?: ReactNode }) {
  const compact = useShellLayout() === 'compact';
  const [info, setInfo] = useState(false);
  const listed = selectedChannel(workspace);
  // External conversations are absent from the directory, but a direct link still opens their read-only feed.
  const id = workspace.location?.page === 'channel' ? workspace.selectedId : undefined;
  const direct = useQuery({
    queryKey: ['workspace', workspace.generation, 'channel', id],
    enabled: Boolean(id && workspace.channels.data && !listed),
    queryFn: () => shell.channel.get({ channelId: id! }),
    retry: false,
  });
  const channel = listed ?? (direct.data?.channel.external ? direct.data.channel : undefined);
  const bots = workspace.bots.data?.bots ?? [];
  const owner = bots.find(bot => bot.id === channel?.ownerBotId);
  const members = channel ? channelMembers(channel, bots) : [];
  const external = channel?.external;
  const externalDetail = external ? `${platformLabel(external.platform)} · ${externalChatTypeLabel(external.chatType)}` : undefined;
  const title = <>
    {external
      ? <PlatformIcon platform={external.platform} size="sm" className="text-muted-foreground" />
      : <Hash className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />}
    <span className="truncate">{channel?.name ?? '频道'}</span>
  </>;
  return <Page data-page="channel">
    <PageHeader>
      <PageTitle>{compact && channel ? <button type="button" aria-haspopup="dialog" className="flex min-h-11 min-w-0 items-center gap-2" onClick={() => setInfo(true)}>
        {title}
      </button> : title}</PageTitle>
      {!compact && channel && <>
        {external && <>
          <span className="inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
            {external.chatType === 'group'
              ? <Users className="size-3.5 shrink-0" aria-hidden="true" />
              : <MessageCircle className="size-3.5 shrink-0" aria-hidden="true" />}
            {externalDetail}
          </span>
          <span className="shrink-0 rounded-sm bg-surface-container px-1.5 py-0.5 text-[11px] font-medium text-muted-foreground">只读</span>
        </>}
        {channel.topic && <p className="min-w-0 flex-1 truncate text-xs text-muted-foreground" title={channel.topic}>{channel.topic}</p>}
        {!channel.rootProject && <span className="hidden shrink-0 items-center gap-1.5 text-xs text-muted-foreground @min-[520px]/column-header:inline-flex" title="负责机器人">
          <Avatar id={channel.ownerBotId} name={owner?.name ?? channel.ownerBotId} avatar={owner?.avatar} primary={owner?.primary} kind="bot" size="sm" className="rounded-md" />
          {owner?.name ?? channel.ownerBotId}
        </span>}
        {!external && members.length > 0 && <span className="hidden shrink-0 items-center @min-[520px]/column-header:inline-flex" title={members.map(member => member.name).join('、')}>
          <span className="flex -space-x-1">{members.slice(0, 4).map((member, index) => <Avatar key={member.id} id={member.id} name={member.name} avatar={member.avatar} primary={member.primary} kind="bot" size="sm" className="rounded-md ring-2 ring-surface-canvas" style={{ zIndex: 4 - index }} />)}</span>
          <span className="ml-1.5 text-xs tabular-nums text-muted-foreground">{members.length}</span>
        </span>}
        {channel.rootProject && (
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            data-channel-bot-profile-trigger=""
            aria-label="机器人资料"
            title="查看项目频道内置机器人资料"
            className="ml-auto shrink-0 text-muted-foreground"
            onClick={() => openSidePanel({
              view: 'bot-profile',
              botId: channel.ownerBotId,
              botName: `#${channel.rootProject}`,
              generation: workspace.generation,
            })}
          >
            <Info className="size-4" aria-hidden="true" />
          </Button>
        )}
      </>}
      {actions && <div className={channel?.rootProject ? 'shrink-0' : 'ml-auto shrink-0'}>{actions}</div>}
    </PageHeader>
    <PageContent fill className="gap-0 p-0">
    {channel ? <>
      {compact && <ActionSheet title={external ? channel.name : `#${channel.name}`} open={info} onOpenChange={setInfo}>
        {!channel.rootProject && <p>负责机器人 {owner?.name ?? channel.ownerBotId}</p>}
        {channel.rootProject && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="w-full"
            onClick={() => {
              setInfo(false);
              openSidePanel({
                view: 'bot-profile',
                botId: channel.ownerBotId,
                botName: `#${channel.rootProject}`,
                generation: workspace.generation,
              });
            }}
          >
            <Info className="size-4" aria-hidden="true" />
            查看频道机器人资料
          </Button>
        )}
        {external ? <p className="flex items-center gap-2 text-sm text-muted-foreground">
          <PlatformIcon platform={external.platform} size="sm" />
          <span>{externalDetail} · 网页端只读</span>
        </p> : <>
          <p className="break-words">{channel.topic || '没有频道主题'}</p>{members.length > 0 && <h3 className="text-sm font-semibold">频道成员</h3>}
          {members.map(member => <p key={member.id} className="flex items-center gap-2"><Avatar id={member.id} name={member.name} avatar={member.avatar} primary={member.primary} kind="bot" />{member.name}</p>)}
        </>}
      </ActionSheet>}
      <WorkspaceConversation api={shell} key={`${workspace.generation}:${channel.id}`} workspace={workspace} channel={channel}
        messageId={workspace.location?.page === 'channel' ? workspace.selectedMessageId : undefined}
        jumpKey={workspace.location?.page === 'channel' ? workspace.selectedJumpKey : undefined} />
    </> : <div className="flex flex-1 items-center justify-center text-sm text-muted-foreground">
      {workspace.channels.isError ? '频道列表暂不可用' : workspace.channels.isPending ? '正在读取频道…' : '请选择频道'}
    </div>}</PageContent>
  </Page>;
}
