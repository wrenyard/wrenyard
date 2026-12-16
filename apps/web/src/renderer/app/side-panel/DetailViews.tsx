import { useQuery } from '@tanstack/react-query';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { ChannelComposer } from '../../pages/channels/ChannelComposer';
import { postChannelMessage } from '../../pages/channels/ChannelConversation';
import { ChannelMessageBody } from '../ChannelMessageBody';
import { transport } from '../../lib/node-transport';

type WorkspaceProps = { api: WorkspaceBridge; generation: number };

export function ThreadView({ api, generation, channelId, threadRootId }: WorkspaceProps & { channelId: string; threadRootId: string }) {
  const params = { channelId, threadRootId };
  const thread = useQuery({ queryKey: ['workspace', generation, 'thread', channelId, threadRootId],
    queryFn: () => api.channel.thread.list(params), refetchInterval: 3000 });
  if (!thread.data) return <p className="px-4 py-3 text-sm text-muted-foreground" role="status">{thread.isError ? '无法读取讨论串' : '正在读取讨论串…'}</p>;
  const { root, replies } = thread.data;
  return <section className="flex min-h-full flex-col">
    <ol className="flex-1 pt-2">
      <ChannelMessageBody message={root} generation={generation} />
      <li role="separator" className="mx-5 my-2 flex items-center gap-2 text-[11px] font-medium text-muted-foreground">{replies.length} 条回复<span className="h-px flex-1 bg-border/60" /></li>
      {replies.map((reply, index) => <ChannelMessageBody key={reply.id} message={reply} generation={generation}
        continued={index > 0 && replies[index - 1].authorId === reply.authorId} />)}
    </ol>
    <div className="sticky bottom-0 bg-surface-canvas px-3 pt-1 pb-3">
      <ChannelComposer compact label="回复讨论串" placeholder="回复讨论串…"
        upload={file => {
          transport.checkWorkspace(generation);
          return api.channel.attachment.upload({ channelId, ...file });
        }} onSend={async (text, uploads) => {
          transport.checkWorkspace(generation);
          await postChannelMessage(api.channel, channelId, text, threadRootId, uploads);
          void thread.refetch({ cancelRefetch: false });
        }} />
    </div>
  </section>;
}
