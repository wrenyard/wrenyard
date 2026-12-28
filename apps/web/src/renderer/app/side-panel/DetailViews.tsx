import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { ChannelComposer } from '../../pages/channels/ChannelComposer';
import { conversationQuery, loadOlderMessages, postChannelMessage } from '../../pages/channels/ChannelConversation';
import { ChannelMessageBody } from '../ChannelMessageBody';
import { transport } from '../../lib/node-transport';
import { pushSidePanel } from '../../lib/side-panel';
import { ticketMentions, type TicketLinkSource } from '../../lib/ticket-refs';
import { useTicketSummaries } from '../../lib/ticket-queries';

type WorkspaceProps = { api: WorkspaceBridge; generation: number };

export function ThreadView({ api, generation, channelId, threadRootId }: WorkspaceProps & { channelId: string; threadRootId: string }) {
  const query = useQuery(conversationQuery(api.channel, generation, channelId, threadRootId));
  const cache = useQueryClient();
  const scroll = useRef<HTMLDivElement>(null);
  const anchor = useRef<{ node: Element; top: number } | undefined>(undefined);
  const pendingOlder = useRef(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const data = query.data;
  const root = data?.messages[0];
  const replies = data?.messages.slice(1) ?? [];
  const oldest = replies[0]?.id;
  const hasMore = data?.hasMore ?? false;
  const keys = [...new Set(data?.messages.flatMap(message => ticketMentions(message.text)) ?? [])].sort();
  const references = useTicketSummaries(api.ticket, generation, { keys }, keys.length > 0);
  const ticketLinks = useMemo<TicketLinkSource | undefined>(() => {
    if (!references.data?.length) return undefined;
    return {
      tickets: new Map(references.data.map(ticket => [ticket.key, ticket])),
      open: ticketKey => pushSidePanel({ view: 'ticket', ticketKey, generation }),
    };
  }, [references.data, generation]);
  useLayoutEffect(() => {
    const el = scroll.current;
    const held = anchor.current;
    if (!el || !held || held.node.getAttribute('data-message-id') === oldest) return;
    anchor.current = undefined;
    el.scrollTop += held.node.getBoundingClientRect().top - held.top;
  }, [oldest]);
  async function loadOlder() {
    if (!oldest || !scroll.current || pendingOlder.current || !hasMore) return;
    const first = scroll.current.querySelector(`[data-message-id="${CSS.escape(oldest)}"]`);
    if (!first) return;
    pendingOlder.current = true;
    setLoadingOlder(true);
    anchor.current = { node: first, top: first.getBoundingClientRect().top };
    const applied = await loadOlderMessages(api.channel, cache, generation, channelId, threadRootId).catch(() => undefined);
    if (!applied) anchor.current = undefined;
    pendingOlder.current = false;
    setLoadingOlder(false);
  }
  if (!data || !root) return <p className="px-4 py-3 text-sm text-muted-foreground" role="status">{query.isError ? '无法读取讨论串' : '正在读取讨论串…'}</p>;
  return <section className="flex min-h-0 min-h-full flex-col">
    <div ref={scroll} className="min-h-0 flex-1 overflow-y-auto" onScroll={({ currentTarget: el }) => {
      if (el.scrollTop < 200) void loadOlder();
    }}>
      {(loadingOlder || hasMore) && <p role="status" className="h-8 px-4 text-center text-xs leading-8 text-muted-foreground">{loadingOlder ? '正在读取更早的回复…' : ''}</p>}
      <ol className="pt-2">
        <ChannelMessageBody message={root} generation={generation} ticketLinks={ticketLinks} />
        <li role="separator" className="mx-5 my-2 flex items-center gap-2 text-[11px] font-medium text-muted-foreground">{data.totalReplies ?? replies.length} 条回复<span className="h-px flex-1 bg-border/60" /></li>
        {replies.map((reply, index) => <ChannelMessageBody key={reply.id} message={reply} generation={generation}
          continued={index > 0 && replies[index - 1].authorId === reply.authorId} ticketLinks={ticketLinks} />)}
      </ol>
    </div>
    <div className="sticky bottom-0 bg-surface-canvas px-3 pt-1 pb-3">
      <ChannelComposer compact label="回复讨论串" placeholder="回复讨论串…"
        upload={file => {
          transport.checkWorkspace(generation);
          return api.channel.attachment.upload({ channelId, ...file });
        }} onSend={async (text, uploads) => {
          transport.checkWorkspace(generation);
          await postChannelMessage(api.channel, channelId, text, threadRootId, uploads);
          void query.refetch({ cancelRefetch: false });
        }} />
    </div>
  </section>;
}
