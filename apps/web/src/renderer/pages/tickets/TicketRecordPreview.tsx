import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { ChannelMarkdown } from '../channels/ChannelMarkdown';
import { requestFailure } from '../../lib/offline-owner';

/** A folded thread record, such as a retired repair report, read from the ticket thread and shown in full. */
export function TicketRecordPreview({ api, generation, ticketKey, messageId, name }: {
  api: WorkspaceBridge; generation: number; ticketKey: string; messageId: string; name: string;
}) {
  const cache = useQueryClient();
  const chatKey = ['workspace', generation, 'ticket', ticketKey, 'chat'];
  const thread = useQuery({ queryKey: chatKey, queryFn: () => api.ticket.chat.list({ key: ticketKey }), enabled: !cache.getQueryData(chatKey) });
  const record = (cache.getQueryData<WorkspaceResult<'ticket.chat.list'>>(chatKey) ?? thread.data)?.messages.find(message => message.id === messageId);
  return <article className="mx-auto min-h-full w-full max-w-3xl break-words px-4 py-5 text-sm @[36rem]:px-6">
    <header className="mb-5 border-b border-border/60 pb-3"><h3 className="text-xl leading-7 font-semibold tracking-tight">{name}</h3>
      <p className="mt-1 font-mono text-xs text-muted-foreground">{ticketKey}</p></header>
    {thread.isPending && <p role="status" className="text-muted-foreground">正在读取记录…</p>}
    {thread.isError && <p role="alert" className="text-destructive">{requestFailure(thread.error, '无法读取记录：')}</p>}
    {!thread.isPending && !record && <p role="status" className="text-muted-foreground">记录已不在讨论串中。</p>}
    {record && <ChannelMarkdown className="text-sm leading-6 text-foreground/90">{record.event?.kind === 'archived' ? record.event.summary : record.text}</ChannelMarkdown>}
  </article>;
}
