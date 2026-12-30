import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { Download } from 'lucide-react';
import { useState } from 'react';
import { createPortal } from 'react-dom';
import { ticketPreviewUrl } from '../../../ticket-evidence';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { Spinner } from '../../components/ui/spinner';
import { useShellLayout } from '../../lib/layout';
import { toast } from '../../lib/notify';
import { requestFailure } from '../../lib/offline-owner';
import { ticketDetailQuery } from '../../lib/ticket-queries';
import { ChannelMarkdown } from '../channels/ChannelMarkdown';
import { downloadTicketFile, InlineTicketMedia } from './TicketAttachmentMedia';

const prototypeHead = `<!doctype html><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'">`;
const widths = { 自适应: '100%', 桌面: '1280px', 手机: '390px' };
const toggle = 'rounded px-2 py-1.5 text-muted-foreground hover:text-foreground aria-pressed:bg-surface-container aria-pressed:text-foreground';

function PrototypeFrame({ text, width }: { text: string; width: string }) {
  // srcDoc inherits its parent's CSP. Mount it in a static shell so the app can keep script-src 'self'.
  const [host, setHost] = useState<HTMLElement | null>(null);
  return <div className="overflow-x-auto rounded-lg border bg-surface-container-low">
    <iframe title="原型视口" src="/prototype.html" style={{ width }} className="mx-auto block h-[70dvh] max-w-none border-0 bg-white"
      onLoad={event => setHost(event.currentTarget.contentDocument?.body ?? null)} />
    {host && createPortal(<iframe title="交互预览" sandbox="allow-scripts" referrerPolicy="no-referrer" srcDoc={prototypeHead + text} />, host)}
  </div>;
}

function HtmlPreview({ text, name, path, truncated }: { text: string; name: string; path: string; truncated?: boolean }) {
  const [source, setSource] = useState(false);
  const [viewport, setViewport] = useState<keyof typeof widths>('自适应');
  const download = useMutation({ mutationFn: () => downloadTicketFile(path, name) });
  return <div className="space-y-3">
    <div className="flex flex-wrap items-center gap-2 text-xs">
      <div role="group" aria-label="查看方式">
        <button type="button" className={toggle} aria-pressed={!source} onClick={() => setSource(false)}>交互预览</button>
        <button type="button" className={toggle} aria-pressed={source} onClick={() => setSource(true)}>源码</button>
      </div>
      {!source && <div role="group" aria-label="视口" className="border-l pl-2">
        {(Object.keys(widths) as (keyof typeof widths)[]).map(label => <button key={label} type="button" className={toggle}
          aria-pressed={viewport === label} onClick={() => setViewport(label)}>{label}</button>)}
      </div>}
      <button type="button" className="ml-auto inline-flex items-center gap-1 py-1.5 hover:underline disabled:opacity-60"
        disabled={download.isPending} onClick={() => download.mutate()}><Download size={14} />下载原文件</button>
    </div>
    {download.isError && <p role="alert" className="text-xs text-destructive">{requestFailure(download.error, '下载失败：')}</p>}
    {truncated && <p role="status" className="text-xs text-muted-foreground">仅显示前 2 MB，交互可能不完整。请下载原文件查看全部内容。</p>}
    {source ? <pre className="overflow-auto rounded-lg border bg-surface-container-low p-3 font-mono text-xs leading-5"><code>{text}</code></pre>
      : <PrototypeFrame text={text} width={widths[viewport]} />}
  </div>;
}

function TextDownloadAction({ path, name }: { path: string; name: string }) {
  const compact = useShellLayout() === 'compact';
  const download = useMutation({
    mutationFn: () => downloadTicketFile(path, name),
    onError: error => toast(requestFailure(error, '下载失败：'), { level: 'error' }),
  });
  return (
    <Button
      variant="ghost"
      size="icon-sm"
      className={cn('text-muted-foreground hover:text-foreground', compact && 'size-11 [&_svg]:size-5')}
      aria-label="下载"
      title="下载"
      aria-busy={download.isPending}
      disabled={download.isPending}
      onClick={() => download.mutate()}
    >
      {download.isPending ? <Spinner /> : <Download aria-hidden="true" />}
    </Button>
  );
}

export function TicketFilePreview({ api, generation, ticketKey, fileId, name, sha256, mime, fileActions }: {
  api: WorkspaceBridge; generation: number; ticketKey: string; fileId: string; name: string; sha256?: string; mime?: string; fileActions?: HTMLElement | null;
}) {
  const ticket = useQueryClient().getQueryData(ticketDetailQuery(api.ticket, generation, ticketKey).queryKey);
  const entry = ticket?.files?.find(item => item.id === fileId);
  const record = entry ?? ticket?.attachments?.find(item => item.id === fileId);
  const digest = sha256 ?? record?.sha256;
  const type = mime ?? record?.mime;
  const direct = !entry?.expired && digest && /^[a-f0-9]{64}$/.test(digest) && (type?.startsWith('image/') || type?.startsWith('video/'))
    ? ticketPreviewUrl(ticketKey, { sha256: digest }) : undefined;
  const file = useQuery({
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'file', fileId],
    queryFn: () => api.ticket.file.read({ key: ticketKey, id: fileId }),
    enabled: !direct,
  });
  const data = direct ? undefined : file.data;
  const source = direct ?? data?.url;
  const html = data?.mime === 'text/html';
  const textPath = !html && data?.kind === 'upload' && data.text !== undefined
    ? ticketPreviewUrl(ticketKey, { sha256: data.id }) : undefined;
  return <article data-lightbox-root="" className={`mx-auto min-h-full w-full break-words px-4 py-5 text-sm @[36rem]:px-6 ${html ? '' : 'max-w-3xl'}`}>
    <header className="mb-5 border-b border-border/60 pb-3"><h3 className="text-xl leading-7 font-semibold tracking-tight">{name}</h3>
      <p className="mt-1 font-mono text-xs text-muted-foreground">{ticketKey}</p></header>
    {!direct && file.isPending && <p role="status" className="text-muted-foreground">正在读取附件…</p>}
    {!direct && file.isError && <p role="alert" className="text-destructive">{requestFailure(file.error, '无法读取附件：')}</p>}
    {html ? <HtmlPreview key={fileId} name={name} path={`/api/evidence/${ticketKey}/${fileId}`} text={data.text ?? ''} truncated={data.truncated} /> : <>
      {fileActions && textPath && createPortal(<TextDownloadAction path={textPath} name={name} />, fileActions)}
      {source && <InlineTicketMedia source={source} label={name} video={(data?.mime ?? type)?.startsWith('video/')} fileActions={fileActions} />}
      {data?.text !== undefined && <ChannelMarkdown className="text-sm leading-6 text-foreground/90">{data.text}</ChannelMarkdown>}
      {data?.truncated && <p className="mt-4 text-xs text-muted-foreground">仅显示前 256 KB。</p>}
    </>}
  </article>;
}
