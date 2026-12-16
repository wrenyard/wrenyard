import { useQuery } from '@tanstack/react-query';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { ChannelMarkdown } from '../channels/ChannelMarkdown';
import { requestFailure } from '../../lib/offline-owner';
import { InlineTicketMedia } from './TicketAttachmentMedia';

export function TicketFilePreview({ api, generation, ticketKey, fileId, name }: {
  api: WorkspaceBridge; generation: number; ticketKey: string; fileId: string; name: string;
}) {
  const file = useQuery({
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'file', fileId],
    queryFn: () => api.ticket.file.read({ key: ticketKey, id: fileId }),
  });
  return <article data-lightbox-root="" className="mx-auto min-h-full w-full max-w-3xl break-words px-4 py-5 text-sm @[36rem]:px-6">
    <header className="mb-5 border-b border-border/60 pb-3"><h3 className="text-xl leading-7 font-semibold tracking-tight">{name}</h3>
      <p className="mt-1 font-mono text-xs text-muted-foreground">{ticketKey}</p></header>
    {file.isPending && <p role="status" className="text-muted-foreground">正在读取附件…</p>}
    {file.isError && <p role="alert" className="text-destructive">{requestFailure(file.error, '无法读取附件：')}</p>}
    {file.data?.url && <InlineTicketMedia source={file.data.url} label={name} video={file.data.mime.startsWith('video/')} />}
    {file.data?.text !== undefined && <ChannelMarkdown className="text-sm leading-6 text-foreground/90">{file.data.text}</ChannelMarkdown>}
    {file.data?.truncated && <p className="mt-4 text-xs text-muted-foreground">仅显示前 256 KB。</p>}
  </article>;
}
