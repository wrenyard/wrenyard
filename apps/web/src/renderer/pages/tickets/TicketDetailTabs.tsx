import { useInfiniteQuery, useQueries } from '@tanstack/react-query';
import { canPlanTicket, ticketAcStatusText, ticketElapsedLabel, ticketSessionActiveStartedAt, ticketSessionPriorElapsedMs } from '@wrenyard/protocol/common';
import { ChevronRight, File, FileCode, FileText, FileType, Film, Play, Wrench } from 'lucide-react';
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { cn } from 'cn';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { openLightbox, useLightboxItem } from '../../components/lightbox-store';
import { EvidenceGallery, galleryItem, useTicketArtifacts } from './EvidenceGallery';
import { downloadTicketFile, TicketDescription } from './TicketAttachmentMedia';
import { StructuredTicketDescription } from './StructuredTicketDescription';
import { parseCiAnsi } from '../../lib/ci-ansi';
import { pushSidePanel } from '../../lib/side-panel';
import { MediaLoading, usePreviewMedia } from './MediaLoading';
import { DEVICE_OFFLINE_NOTICE, offlineOwner, type OfflineOwner } from '../../lib/offline-owner';
import { compactModelLabel, resolveModelDisplayParts, useModelDisplayCatalog } from '../../lib/model-display';
import { actorRoleLabel, sessionRoleLabel } from '../../lib/role-labels';
import { ClientIcon } from '../../components/ClientIcon';
import { useDevices } from '../../lib/queries';
import { criterionMedia, ticketPreviewUrl, type TicketArtifact } from '../../../ticket-evidence';
import { prefetchEvidenceImage } from '../../lib/use-evidence-source';
import { mergeRefs, useInViewport } from '../../lib/use-in-viewport';
import { StatusDot, StatusDotSlot, type StatusTone } from '../../components/status-label';
import { manualPromptQuery, sessionTitle } from './session-title';
import { SessionTodoMetric } from './SessionTodoMetric';
import type { CiReveal } from './TicketThread';
import { InspectorRows, InspectorSection } from './InspectorSection';
import { TicketChangesSection } from './TicketChangesSection';
import { useNow, useNowPast } from '../../hooks/use-now';
import { uploadTicketFiles, useTicketFiles, TicketFilePicker } from './TicketFilePicker';
import { useIntentMutation } from './IntentControls';
import { TicketTypeIcon } from '../../components/TicketTypeIcon';
import { WorkStatusIcon } from '../../components/WorkStatusIcon';
import { useTicketSummaries } from '../../lib/ticket-queries';
import { CreateTicketShortcut } from '../board/CreateTicketButton';
import { idleDeadlines, ticketTypeLabels, workPrerequisites, workStatus, type WorkTicket } from '../board/model';
import type { TicketViewState, DetailTab } from './workbench-state';

type Ticket = WorkspaceResult<'ticket.get'>;
type CiItem = Ticket['ci']['items'][number];
type TicketFile = Ticket['files'][number];
type Sessions = WorkspaceResult<'ticket.session.list'>;
export interface SessionReveal { sessionId: string; nonce: number }


function ciFailed(item: CiItem) { return item.state === 'failed' || item.state === 'timeout'; }
function reveals(reveal: CiReveal | undefined, items: readonly CiItem[], index: number) {
  const item = items[index];
  if (!reveal || !item || reveal.command !== item.command) return false;
  if (reveal.source !== undefined && reveal.source !== item.source) return false;
  const sourceIndex = items.slice(0, index).filter(other => other.source === item.source).length;
  return reveal.index === undefined || reveal.index === sourceIndex;
}
function duration(milliseconds: number) {
  const tenths = Math.round(milliseconds / 100);
  if (tenths < 600) return `${(tenths / 10).toFixed(1)}s`;
  const seconds = Math.round(milliseconds / 1000);
  return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
}
const ciAnsiColors: Record<number, string | undefined> = {
  30: 'text-neutral-950 dark:text-neutral-400', 31: 'text-red-900 dark:text-red-400', 32: 'text-green-900 dark:text-green-400',
  33: 'text-yellow-900 dark:text-yellow-400', 34: 'text-blue-900 dark:text-blue-400', 35: 'text-fuchsia-900 dark:text-fuchsia-400',
  36: 'text-cyan-900 dark:text-cyan-400', 37: 'text-neutral-800 dark:text-neutral-200', 90: 'text-neutral-700 dark:text-neutral-300',
  91: 'text-red-800 dark:text-red-300', 92: 'text-green-800 dark:text-green-300', 93: 'text-yellow-800 dark:text-yellow-300',
  94: 'text-blue-700 dark:text-blue-300', 95: 'text-fuchsia-800 dark:text-fuchsia-300', 96: 'text-cyan-800 dark:text-cyan-300', 97: 'text-neutral-600 dark:text-white',
};

export function ciRunning(ticket: Ticket) {
  return ticket.live_stage?.kind === 'spec_tests' || ticket.live_stage?.kind === 'project_ci' || !!ticket.ci?.items.some(item => item.state === 'running');
}

function CiLog({ api, generation, ticketKey, uri, enabled, running }: {
  api: WorkspaceBridge['ticket']['ci']; generation: number; ticketKey: string; uri: string; enabled: boolean; running: boolean;
}) {
  const log = useInfiniteQuery({
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'ci-log', uri, running], initialPageParam: 0,
    refetchInterval: running ? 1800 : false,
    queryFn: ({ pageParam: cursor }) => api.log({ key: ticketKey, uri, cursor }), getNextPageParam: page => page.nextCursor ?? undefined, enabled,
  });
  const output = useRef<HTMLPreElement>(null);
  const pages = log.data?.pages;
  const spans = useMemo(() => parseCiAnsi(pages?.flatMap(page => page.chunks) ?? []), [pages]);
  useEffect(() => { if (output.current) output.current.scrollTop = output.current.scrollHeight; }, [pages]);
  if (pages?.some(page => page.expired)) return <p className="text-xs text-muted-foreground">日志已过期（7 天）</p>;
  return <div className="space-y-1.5">
    {log.hasNextPage && <button type="button" disabled={log.isFetchingNextPage} onClick={() => void log.fetchNextPage()} className="min-h-8 text-xs text-primary disabled:opacity-60">加载更多输出</button>}
    {log.isFetching && !pages?.length && <p role="status" className="text-xs text-muted-foreground">正在读取日志…</p>}
    {log.isError && <p role="alert" className="text-xs text-destructive">无法读取 CI 日志</p>}
    {!!pages?.length && <pre ref={output} className="max-h-80 overflow-auto rounded-lg bg-surface-container-low p-2.5 font-mono text-[11px] leading-[1.55] break-words whitespace-pre-wrap">
      {spans.length ? spans.map(({ stream, text, color, bold, dim }, index) => <span key={index} className={cn(
        (color !== undefined && ciAnsiColors[color]) || (stream === 'err' ? 'text-red-800 dark:text-red-400' : 'text-foreground/85'), bold && 'font-bold', dim && 'opacity-85')}>{text}</span>) : running ? '等待命令输出…' : '无输出'}
    </pre>}
  </div>;
}
const ciStates: Record<CiItem['state'], { tone: StatusTone; label: string }> = {
  passed: { tone: 'success', label: '通过' }, failed: { tone: 'danger', label: '失败' }, timeout: { tone: 'danger', label: '超时' },
  skipped: { tone: 'muted', label: '跳过' }, running: { tone: 'running', label: '运行中' }, not_run: { tone: 'idle', label: '未运行' },
};
function RunningTime({ start }: { start?: string }) {
  const now = useNow();
  const elapsed = start ? now - Date.parse(start) : NaN;
  return <span className="shrink-0 text-[11px] tabular-nums">运行中{Number.isFinite(elapsed) && ` · ${ticketElapsedLabel(elapsed)}`}</span>;
}
function CiRow({ item, index, api, generation, ticketKey, offline, view, reveal }: {
  item: CiItem; index: number; api: WorkspaceBridge; generation: number; ticketKey: string; offline: boolean; view?: TicketViewState; reveal?: CiReveal;
}) {
  const rowKey = `${item.source}:${index}:${item.command}:${ciFailed(item)}`;
  const [open, setOpen] = useState(() => !!reveal || (view?.checks.get(rowKey) ?? ciFailed(item)));
  useLayoutEffect(() => { if (reveal) setOpen(true); }, [reveal]);
  const running = !offline && item.state === 'running';
  const state = ciStates[item.state];
  return <details data-ci-command="" data-ci-index={index} open={open} className="group/ci-row w-full min-w-0 scroll-m-4" onToggle={event => {
    view?.checks.set(rowKey, event.currentTarget.open);
    setOpen(event.currentTarget.open);
  }}>
    <summary title={item.command} className="flex min-h-9 w-full min-w-0 cursor-pointer list-none items-center gap-2.5 rounded-md px-1 marker:hidden hover:bg-surface-container-low">
      <StatusDotSlot tone={item.state === 'running' && offline ? 'muted' : state.tone} aria-label={state.label} />
      <code className="min-w-0 flex-1 truncate font-mono text-[12.5px]">{item.command}</code>
      <span className="shrink-0 rounded-sm bg-surface-container px-1 text-[10px] text-muted-foreground">{item.source === 'ticket' ? '单据' : '项目'}</span>
      {item.state === 'failed' && item.exit !== undefined && <span className="shrink-0 text-[11px] text-destructive">退出 {item.exit}</span>}
      {running ? <RunningTime start={item.started_at} /> : item.state === 'not_run' ? <span className="shrink-0 text-[11px] text-muted-foreground">{state.label}</span>
        : item.duration_ms !== undefined && <span className="shrink-0 font-mono text-[11px] tabular-nums text-muted-foreground">{duration(item.duration_ms)}</span>}
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-open/ci-row:rotate-90" aria-hidden="true" />
    </summary>
    <div className="min-w-0 space-y-2 pb-3 pl-6.5">
      {item.log_uri ? (offline ? <p role="status" className="text-xs text-muted-foreground">{DEVICE_OFFLINE_NOTICE}</p> : <CiLog api={api.ticket.ci} generation={generation} ticketKey={ticketKey} uri={item.log_uri} enabled={open} running={running} />) : <p className="text-xs text-muted-foreground">{running ? '等待命令输出…' : '无输出'}</p>}
    </div>
  </details>;
}
export function TicketCiPanel({ ticket, api, generation, reveal, offline = false, view, tabbed = false }: {
  ticket: Ticket; api: WorkspaceBridge; generation: number; reveal?: CiReveal; offline?: boolean; view?: TicketViewState; tabbed?: boolean;
}) {
  const { ci = { items: [], passed: 0, total: 0 } } = ticket;
  const commands = useRef<HTMLElement>(null);
  const [all, setAll] = useState(view?.showAll ?? false);
  const stage = ticket.live_stage;
  const items = ci.items.map((item, index) => {
    const live = stage?.inspect?.kind === 'ci' && stage.inspect.index === index ? stage.inspect : undefined;
    if (live || item.state === 'running') item = { ...item, state: 'running', log_uri: live?.log_uri ?? item.log_uri,
      started_at: item.started_at ?? stage?.started_at ?? ci.last?.started_at };
    return { item, index };
  }).sort((a, b) => Number(ciFailed(b.item)) - Number(ciFailed(a.item)));
  const target = reveal ? ci.items.findIndex((_, index) => reveals(reveal, ci.items, index)) : -1;
  useLayoutEffect(() => {
    const list = commands.current;
    if (!reveal || !list) return;
    if (!all && items.slice(5).some(row => row.index === target)) {
      setAll(true);
      if (view) view.showAll = true;
      return;
    }
    const details = list.closest('details');
    if (details) details.open = true;
    const row = list.querySelector<HTMLDetailsElement>(`[data-ci-index="${target}"]`);
    if (row) row.open = true;
    (row ?? details)?.querySelector('summary')?.focus({ preventScroll: true });
    (row ?? details ?? list).scrollIntoView?.({ block: 'start' });
  }, [reveal, target, all]);
  if (!ci.items.length) return null;
  const failed = items.filter(({ item }) => ciFailed(item)).length;
  const active = offline ? 0 : items.filter(({ item }) => item.state === 'running').length;
  const pending = ci.total - ci.passed - failed - active;
  const last = ci.last;
  const date = last ? new Date(last.started_at) : undefined;
  const time = date && Number.isFinite(date.getTime()) ? date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false }) : '';
  const running = !offline && ciRunning(ticket);
  const latest = running ? `运行中${last?.target ? ` · ${last.target}` : ''}` : last ? `最近一次：${[last.target, time].filter(Boolean).join(' · ')}` : '尚未运行';
  return <InspectorSection name="自动化测试" count={`${ci.passed}/${ci.total}`} collapsible={!tabbed}
    running={running && <StatusDot tone="running" aria-label="运行中" />}
    action={items.length > 5 && <button type="button" className="px-1 text-xs text-muted-foreground hover:text-foreground"
      onClick={() => { setAll(!all); if (view) view.showAll = !all; }}>{all ? '收起' : '查看全部'}</button>}>
    <div className="flex h-[2.5px] gap-px overflow-hidden bg-surface-container-low" aria-hidden="true">
      {ci.passed > 0 && <span className="bg-success" style={{ width: `${ci.passed / ci.total * 100}%` }} />}
      {failed > 0 && <span className="bg-destructive" style={{ width: `${failed / ci.total * 100}%` }} />}
      {active > 0 && <span className="bg-success/60 motion-safe:animate-pulse" style={{ width: `${active / ci.total * 100}%` }} />}
      {pending > 0 && <span className="bg-muted-foreground/20" style={{ width: `${pending / ci.total * 100}%` }} />}
    </div>
    <section ref={commands} aria-label="CI 命令" className="min-w-0 space-y-0.5 pt-1">
      <p className="text-[11px] text-muted-foreground">{latest}</p>
      {(all ? items : items.slice(0, 5)).map(({ item, index }) => <CiRow key={`${item.source}-${index}-${item.command}-${ciFailed(item)}`}
        view={view} reveal={index === target ? reveal : undefined} item={item} index={index} api={api} generation={generation} ticketKey={ticket.key} offline={offline} />)}
    </section>
  </InspectorSection>;
}

const previewCount = 4;

function inspectorPreviews({ key, files = [], ac = [] }: Pick<Ticket, 'key' | 'files' | 'ac'>, artifacts: TicketArtifact[], seen = new Set<string | undefined>()) {
  const acceptance = ac.map(item => {
    const linked = criterionMedia(files, item);
    const previews = linked.filter(file => { const id = file.sha256 ?? file.uri; if (seen.has(id)) return false; seen.add(id); return true; });
    return { item, files: previews };
  });
  const evidence = artifacts.flatMap(artifact => { if (seen.has(artifact.sha256)) return []; seen.add(artifact.sha256); return [galleryItem(key, artifact)]; });
  return { acceptance, evidence };
}

/** The inspector may still be behind a tab when the ticket opens. Warm one row of images only. */
export function useTicketThumbnailPrefetch({ key, meta, files, attachments, ac }: Ticket, offline: boolean) {
  const artifacts = meta?.acceptance_evidence;
  useEffect(() => {
    if (offline || !(files?.length || attachments?.length || artifacts?.length)) return;
    const { acceptance, evidence } = inspectorPreviews({ key, files, ac }, artifacts ?? []);
    const expired = new Set(files?.filter(file => file.expired).map(file => file.sha256));
    const paths = new Set<string>();
    function addImage(file: Pick<TicketFile, 'sha256' | 'mime'>) {
      if (file.sha256 && !expired.has(file.sha256) && file.mime.startsWith('image/')) paths.add(ticketPreviewUrl(key, { sha256: file.sha256 }));
    }
    for (const card of acceptance) card.files.slice(0, previewCount).forEach(addImage);
    for (const item of evidence) {
      if (item.src && item.mediaType === 'image' && !expired.has(item.sha256)) paths.add(item.src);
    }
    const uploads = files?.length ? files.filter(file => file.kind === 'upload') : attachments;
    uploads?.forEach(addImage);
    Array.from(paths).slice(0, previewCount).forEach(path => prefetchEvidenceImage(`${path}?w=320`));
  }, [key, artifacts, files, attachments, ac, offline]);
}

function AcCard({ item, ticket, files, generation }: { item: NonNullable<Ticket['ac']>[number]; ticket: Ticket; files: TicketFile[]; generation: number }) {
  const tone = item.status === 'passed' ? 'success' : item.status === 'failed' ? 'danger' : item.status === 'skipped' ? 'muted' : 'warning';
  const label = ticketAcStatusText[item.status];
  const judge = item.checked_by === 'user' || item.checked_by === 'human' ? '你' : item.checked_by === 'ticket-bot' ? '单据助手' : item.checked_by ? actorRoleLabel(item.checked_by) : item.checked_by;
  const note = item.note && judge && !item.note.startsWith(`${judge}：`) ? `${judge}：${item.note}` : item.note;
  function openDetail() { pushSidePanel({ view: 'ticket-evidence-detail', ticketKey: ticket.key, criterionId: item.id, generation }); }
  function activate(event: KeyboardEvent<HTMLElement>) {
    if (event.target !== event.currentTarget || (event.key !== 'Enter' && event.key !== ' ')) return;
    event.preventDefault();
    openDetail();
  }
  return <article aria-label={`${item.title} · ${label}`} role="button" tabIndex={0} onClick={event => {
    if ((event.target as Element).closest('button')) return;
    openDetail();
  }} onKeyDown={activate} className="grid grid-cols-[1rem_minmax(0,1fr)_auto] gap-x-2 gap-y-1.5 rounded-md p-1 text-left hover:bg-surface-container-low focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary">
    <StatusDotSlot className="col-start-1 h-5" tone={tone} />
    <header className="col-start-2 col-end-4 grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-baseline gap-2">
      <div className="min-w-0"><h4 className="text-sm leading-5 font-semibold">{item.title}</h4>
        {item.description && <div className="line-clamp-2 text-xs leading-5 text-muted-foreground"><p className="contents wrap-anywhere">{item.description}</p></div>}
      </div><span data-acceptance-status={item.status} className="shrink-0 text-[11px] text-muted-foreground">{label}</span>
    </header>
    {note && <p className="col-start-2 col-end-4 text-xs leading-5 text-muted-foreground">{note}</p>}
    {files.length > 0 && <div data-lightbox-root="" className="col-start-2 col-end-4 grid grid-cols-4 gap-1.5">{files.slice(0, previewCount).map((file, index) => <MediaPreview key={file.id} ticket={ticket} file={file} overflow={index === previewCount - 1 ? files.length - previewCount : 0} />)}</div>}
  </article>;
}
export function MediaPreview({ ticket, file, overflow }: { ticket: Ticket; file: TicketFile; overflow: number }) {
  const source = !file.expired && file.sha256 ? ticketPreviewUrl(ticket.key, { sha256: file.sha256 }) : undefined;
  const video = file.mime.startsWith('video/');
  const { ref: viewportRef, visible } = useInViewport<HTMLButtonElement>({ disabled: video });
  const { src, originalPath, localUrl, loading, error, onLoad, onError } = usePreviewMedia(
    video ? undefined : source,
    320,
    video ? undefined : { enabled: visible },
  );
  const register = useLightboxItem(
    video
      ? (source ? { src: source, originalPath: source, name: file.name, mediaType: 'video' } : undefined)
      : (src && !error ? { src, originalPath, localUrl, name: file.name, mediaType: 'image' } : undefined),
  );
  if (file.expired || (!video && error) || (video && !source)) {
    return <div role="status" className="grid h-12 rounded-sm bg-surface-container text-[10px] text-muted-foreground">{file.expired ? '已过期' : error ?? '无法加载预览'}</div>;
  }
  if (video) {
    return <button ref={register} type="button" data-video-thumbnail="" aria-label={`播放视频 · ${file.name}`}
      className="relative grid h-12 place-items-center overflow-hidden rounded-sm bg-surface-container text-muted-foreground transition-colors hover:bg-surface-container-high"
      onClick={event => { event.stopPropagation(); openLightbox(event.currentTarget); }}>
      <span className="grid size-6 place-items-center rounded-full bg-background/85 text-foreground shadow-xs">
        <Play className="size-3 translate-x-px fill-current" aria-hidden="true" />
      </span>
      {overflow > 0 && <span className="absolute inset-0 grid place-items-center bg-foreground/55 text-xs font-semibold text-background">+{overflow}</span>}
    </button>;
  }
  const className = cn('size-full object-cover', loading && 'opacity-0');
  return <button ref={mergeRefs(viewportRef, register)} type="button" disabled={!src} aria-label={`放大图片 · ${file.name}`} className="relative h-12 overflow-hidden rounded-sm bg-surface-container" onClick={event => { event.stopPropagation(); openLightbox(event.currentTarget); }}>
    {loading && <MediaLoading className="absolute inset-0" />}
    {src && <img src={src} alt={file.name} loading="lazy" className={className} onLoad={onLoad} onError={onError} />}
    {!loading && overflow > 0 && <span className="absolute inset-0 grid place-items-center bg-foreground/55 text-xs font-semibold text-background">+{overflow}</span>}
  </button>;
}
function fileSize(bytes: number | undefined) {
  if (bytes === undefined) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}
const inspectorRowInset = 'px-1';
const inspectorIconSlot = 'grid size-6 shrink-0 place-items-center';

function AttachmentRow({ ticket, file, api, generation, offline }: { ticket: Ticket; file: TicketFile; api: WorkspaceBridge; generation: number; offline: boolean }) {
  const [error, setError] = useState('');
  const image = file.mime.startsWith('image/');
  const thumbnail = image && file.kind !== 'evidence' && file.sha256 ? ticketPreviewUrl(ticket.key, { sha256: file.sha256 }) : undefined;
  const { ref: viewportRef, visible } = useInViewport<HTMLLIElement>({ disabled: !thumbnail });
  const { src, loading, error: previewError, onLoad, onError } = usePreviewMedia(thumbnail, 320, { enabled: visible });
  const video = file.mime.startsWith('video/');
  const text = file.mime.startsWith('text/');
  const Icon = file.mime === 'text/html' ? FileCode : file.mime === 'application/pdf' ? FileType : text || file.kind === 'spec' ? FileText : video ? Film : File;
  async function download() {
    try {
      const result = await api.ticket.file.read({ key: ticket.key, id: file.id });
      if (!result.url) throw new Error('此文件不可下载');
      await downloadTicketFile(result.url, file.name);
    } catch (reason) { setError(reason instanceof Error ? reason.message : '无法打开附件'); }
  }
  return <li ref={viewportRef} className={cn('min-w-0', file.expired && 'opacity-60')}>
    <button type="button" title={offline ? DEVICE_OFFLINE_NOTICE : file.uri.replace(/^workspace:\/\//, '')} disabled={offline} className={cn('flex min-h-9 w-full min-w-0 items-center gap-2 py-1 text-left disabled:opacity-60', inspectorRowInset)} onClick={() => {
      if (image || video || text) pushSidePanel({ view: 'ticket-file', generation, ticketKey: ticket.key, fileId: file.id,
        name: file.name, mime: file.mime, sha256: file.expired ? undefined : file.sha256 });
      else void download();
    }}>
      <span className={cn('relative overflow-hidden rounded-sm bg-surface-container text-muted-foreground', inspectorIconSlot)}>
        {loading && <MediaLoading className="absolute inset-0" />}
        {src && !previewError ? <img src={src} alt="" className={cn('size-6 object-cover', loading && 'opacity-0')} onLoad={onLoad} onError={onError} /> : !loading && <Icon className="size-3.5" />}
      </span>
      <span className="min-w-0 flex-1"><span className="block truncate text-xs">{file.name}</span>{error && <span role="alert" className="block text-xs text-destructive">{error}</span>}</span>
      <span className="shrink-0 font-mono text-[11px] text-muted-foreground">{file.expired ? '已过期' : fileSize(file.bytes)}</span>
    </button>
  </li>;
}

export function TicketInspector({ ticket, api, generation, reveal, sessions, sessionsPending, sessionsError, offline, tab, highlighted, view }: {
  ticket: Ticket; api: WorkspaceBridge; generation: number; reveal?: CiReveal; sessions: Sessions; sessionsPending: boolean; sessionsError?: string;
  offline?: OfflineOwner; tab?: DetailTab; highlighted?: string; view: TicketViewState;
}) {
  const planning = canPlanTicket(ticket.type);
  const canAdd = !offline && !!api.ticket.attachment?.upload && !!api.ticket.update;
  const tabbed = tab !== undefined;
  const changes = !tab || tab === 'changes';
  const verification = !planning && (!tab || tab === 'verification');
  const attachments = !tab || tab === 'attachments';
  const related = !tab || tab === 'related';
  const { files: listed } = useTicketArtifacts(api.ticket, generation, ticket, attachments && !offline);
  const files = listed ?? ticket.files ?? [];
  return <>
    {changes && !planning && <TicketChangesSection tabbed={tabbed} ticket={ticket} api={api} generation={generation} offline={offline} />}
    {verification && <TicketCiPanel tabbed={tabbed} view={view} ticket={ticket} api={api} generation={generation} reveal={reveal} offline={!!offline} />}
    {verification && !(ticket.ci?.items?.length ?? 0) && <p className="py-8 text-center text-muted-foreground">无</p>}
    {attachments && (files.length > 0 || canAdd || tab === 'attachments') && <AttachmentsSection tabbed={tabbed} ticket={ticket} api={api} generation={generation} files={files} canAdd={canAdd} offline={!!offline} />}
    {tab === 'sessions' && !sessions.length && !sessionsPending && !sessionsError && <p className="py-8 text-center text-muted-foreground">无</p>}
    {(!tab || tab === 'sessions') && (sessions.length > 0 || sessionsPending || sessionsError) &&
      <TicketSessionsPanel standalone={tab === 'sessions'} api={api} ticketKey={ticket.key} generation={generation} sessions={sessions}
        pending={sessionsPending} error={sessionsError} highlighted={highlighted} offline={!!offline} />}
    {related && <RelatedTickets tabbed={tabbed} ticket={ticket} api={api} generation={generation} />}
  </>;
}

export function sessionTabElapsedMs(session: Sessions[number], now: number): number | undefined {
  if (session.status !== 'running') return session.elapsedMs;
  const startedAt = session.activeStartedAt ?? ticketSessionActiveStartedAt(session) ?? session.createdAt;
  const started = Date.parse(startedAt);
  if (!Number.isFinite(started)) return session.priorElapsedMs;
  const prior = session.priorElapsedMs ?? (session.continuations?.length ? (ticketSessionPriorElapsedMs(session) ?? 0) : 0);
  return prior + Math.max(0, now - started);
}

export function TicketSessionsPanel({ standalone, api, ticketKey, generation, sessions, pending, error, highlighted, offline }: {
  standalone: boolean; api: WorkspaceBridge; ticketKey: string; generation: number; sessions: Sessions;
  pending: boolean; error?: string; highlighted?: string; offline: boolean;
}) {
  const now = useNow();
  const modelCatalog = useModelDisplayCatalog();
  const manual = sessions.filter(session => session.kind === 'manual');
  const prompts = useQueries({ queries: manual.map(({ sessionId }) => manualPromptQuery({ api, ticketKey, generation, sessionId }, !offline)) });
  const byId = new Map(manual.map(({ sessionId }, i) => [sessionId, prompts[i].data]));
  const rows = sessions.toSorted((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  const content = <>
    {error !== undefined && <p role="alert" className="text-xs text-destructive">{error}</p>}
    {rows.length > 0 && <InspectorRows label="会话记录">{rows.map(session => {
      const elapsed = sessionTabElapsedMs(session, now);
      const elapsedText = elapsed !== undefined && Number.isFinite(elapsed) ? ticketElapsedLabel(elapsed) : undefined;
      const role = sessionRoleLabel(session.kind);
      const title = sessionTitle(session, undefined, byId.get(session.sessionId));
      const modelParts = resolveModelDisplayParts(session.model, modelCatalog);
      const modelLabel = modelParts?.label ?? '';
      const hasMetrics = Boolean(elapsedText || session.plan || session.toolCalls !== undefined);
      const openSession = () => pushSidePanel({ view: 'transcript', ticketKey, sessionId: session.sessionId, generation });
      return <li key={session.sessionId} data-session-id={session.sessionId} data-highlighted={session.sessionId === highlighted || undefined} className="relative flex min-h-11 min-w-0 items-center gap-2 rounded-md px-1 py-1.5 hover:bg-surface-container-low/60 data-[highlighted=true]:bg-primary/10">
        <button type="button" disabled={offline} title={offline ? DEVICE_OFFLINE_NOTICE : [title, modelLabel].filter(Boolean).join(' · ')} className="flex min-w-0 flex-1 items-center gap-2.5 text-left after:absolute after:inset-0 disabled:opacity-60"
          onClick={openSession}>
          {session.status === 'running' && !offline ? <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center"><svg data-session-running="" role="img" aria-label="运行中" viewBox="0 0 14 14" fill="none" stroke="currentColor"
            className="size-3.5 shrink-0 animate-[spin_1.1s_linear_infinite] motion-reduce:animate-none [[data-motion=reduce]_&]:animate-none">
            <circle cx="7" cy="7" r="6" opacity="0.18" /><path d="M7 1a6 6 0 0 1 6 6" />
          </svg></span>
            : <StatusDotSlot tone="muted" aria-label="空闲" />}
          <span data-slot="session-identity" className="min-w-0 flex-1">
            <span className="block truncate text-[13px] leading-5 font-medium">{title}</span>
            <span className="flex min-w-0 items-center gap-1 text-[11px] leading-4 text-muted-foreground">
              <span className="shrink-0">{role}</span>
              {modelParts && (
                <>
                  <span aria-hidden="true" className="shrink-0">·</span>
                  <span data-slot="session-model" className="inline-flex min-w-0 items-center gap-1" title={modelParts.label}>
                    <ClientIcon client={modelParts.clientId} label={modelParts.clientIcon !== 'unknown' ? modelParts.client : undefined} size={14} className="shrink-0" />
                    <span className="truncate">{compactModelLabel(modelParts)}</span>
                  </span>
                </>
              )}
            </span>
          </span>
        </button>
        {hasMetrics && (
          <span data-slot="session-metrics" className={cn('flex shrink-0 flex-col items-end font-mono text-[11px] tabular-nums text-muted-foreground', offline && 'opacity-60')}>
            {elapsedText && <span className="leading-5">{elapsedText}</span>}
            {(session.plan || session.toolCalls !== undefined) && (
              <span className="flex items-center gap-2 leading-4">
                {session.plan && <SessionTodoMetric plan={session.plan} running={session.status === 'running' && !offline} />}
                {session.toolCalls !== undefined && (
                  <span
                    data-slot="session-tool-calls"
                    title={`${session.toolCalls} 次工具调用`}
                    aria-label={`${session.toolCalls} 次工具调用`}
                    className="relative z-1 inline-flex items-center gap-1"
                    onClick={offline ? undefined : openSession}
                  >
                    <Wrench aria-hidden="true" className="size-3 shrink-0" />
                    <span>{session.toolCalls}</span>
                  </span>
                )}
              </span>
            )}
          </span>
        )}
      </li>;
    })}</InspectorRows>}
    {!rows.length && !error && pending && <p role="status" className="text-xs text-muted-foreground">正在读取会话…</p>}
  </>;
  return standalone ? content : <InspectorSection name="会话" count={sessions.length}>{content}</InspectorSection>;
}

function AttachmentsSection({ tabbed, ticket, api, generation, files, canAdd, offline }: { tabbed: boolean; ticket: Ticket; api: WorkspaceBridge; generation: number; files: TicketFile[]; canAdd: boolean; offline: boolean }) {
  const mutation = useIntentMutation(generation, ticket.key);
  const selection = useTicketFiles(!canAdd || mutation.isPending);
  function add() {
    mutation.mutate(async () => {
      const uploads = await uploadTicketFiles(api.ticket, selection.files);
      return api.ticket.update({ key: ticket.key, uploads });
    }, { onSuccess: selection.clear });
  }
  return <InspectorSection name="附件" collapsible={!tabbed} count={files.length} action={canAdd && <TicketFilePicker compact inset selection={selection} disabled={mutation.isPending} />}>
    {canAdd && selection.files.length > 0 && <button type="button" disabled={mutation.isPending} className="text-xs text-primary disabled:opacity-60" onClick={add}>{mutation.isPending ? '正在上传…' : `上传 ${selection.files.length} 个附件`}</button>}
    {offline && <p className="text-xs text-muted-foreground">{DEVICE_OFFLINE_NOTICE}</p>}
    <div {...selection.inputEvents} className={cn('min-h-8', selection.over && 'ring-2 ring-primary')}>
      {canAdd && !files.length && <p className="py-2 text-xs text-muted-foreground">拖放文件到此处</p>}
      {!files.length && !canAdd && <p className="py-8 text-center text-xs text-muted-foreground">暂无附件</p>}
      <InspectorRows label="附件文件">{files.map(file => <AttachmentRow key={file.id} ticket={ticket} file={file} api={api} generation={generation} offline={offline} />)}</InspectorRows>
    </div>
  </InspectorSection>;
}

const taskRank = { in_progress: 1, blocked: 1, done: 2, todo: 3, backlog: 3, cancelled: 4 };

function RelatedTickets({ tabbed, ticket, api, generation }: { tabbed: boolean; ticket: Ticket; api: WorkspaceBridge; generation: number }) {
  const storyTasks = ticket.story_tasks?.filter(task => !canPlanTicket(task.type)) ?? [];
  const children = new Map([...storyTasks, ...ticket.children].map(child => [child.key, child]));
  const parentKey = ticket.story_key ?? ticket.parent;
  const dependencies = [
    ...(parentKey ? [{ key: parentKey, relation: ticket.story_key ? '父单 · 随父单执行' : '父单' }] : []),
    ...(ticket.blocked_by ?? []).map(key => ({ key, relation: '被阻塞' })),
    ...(ticket.blocks ?? []).map(key => ({ key, relation: '阻塞' })),
  ];
  const keys = [...new Set([...children.keys(), ...dependencies.map(row => row.key)])];
  const live = useTicketSummaries(api.ticket, generation, { keys }, keys.length > 0);
  const devices = useDevices();
  const now = useNowPast(idleDeadlines(live.data ?? []));
  const byKey = new Map(live.data?.map(row => [row.key, row]));
  const prerequisites = new Map<string, Pick<WorkTicket, 'status'>>(byKey);
  prerequisites.set(ticket.key, ticket);
  const missing = [...new Set(live.data?.flatMap(workPrerequisites))].filter(key => !prerequisites.has(key));
  const extra = useTicketSummaries(api.ticket, generation, { keys: missing }, missing.length > 0);
  for (const row of extra.data ?? []) prerequisites.set(row.key, row);
  function rank(child: Pick<Ticket, 'key' | 'status'>) {
    const row = byKey.get(child.key);
    return row?.reviewNeeded ? 0 : taskRank[row?.status ?? child.status];
  }
  const tasks = [...children.values()].filter(child => !canPlanTicket(child.type)).sort((a, b) => rank(a) - rank(b));
  const stories = [...children.values()].filter(child => child.type === 'story');
  const groups: { label: string; rows: { key: string; relation?: string }[] }[] = [
    { label: '执行任务', rows: tasks },
    { label: '子 Story', rows: stories },
    { label: '父单与依赖', rows: dependencies },
  ];
  const count = tasks.length + stories.length + dependencies.length;
  const canCreateChild = canPlanTicket(ticket.type) && ticket.status !== 'cancelled';
  if (!count && !canCreateChild) {
    return tabbed ? <InspectorSection name="相关单据" collapsible={false} count={0}><p className="py-8 text-center text-xs text-muted-foreground">暂无相关单据</p></InspectorSection> : null;
  }
  return <InspectorSection name="相关单据" collapsible={!tabbed} count={count}
    action={canCreateChild && <CreateTicketShortcut api={api} generation={generation} parent={ticket} project={ticket.project} />}>
    <div className="space-y-3">{groups.map(({ label, rows }) => rows.length > 0 && <div key={label}>
      <h4 className={cn('flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground', inspectorRowInset)}>{label}<span className="tabular-nums">{rows.length}</span></h4>
      <InspectorRows label={label}>{rows.map(({ key, relation }) => {
        const row = byKey.get(key);
        const item = row ?? children.get(key);
        const title = item?.title ?? key;
        const type = item?.type;
        const status = row && workStatus(row, now, Boolean(offlineOwner(row, devices)), prerequisites);
        const execution = type && !canPlanTicket(type);
        const review = execution && row?.reviewNeeded;
        const evidence = !relation && execution && (review || item?.status === 'done');
        return <li key={`${relation}-${key}`} className="flex min-w-0 items-center">
          <button type="button" className={cn('flex min-w-0 flex-1 items-center gap-2 py-2 text-left', inspectorRowInset)}
            onClick={() => pushSidePanel({ view: 'ticket', ticketKey: key, generation })}>
            <WorkStatusIcon status={status === 'queued' && row?.status === 'backlog' ? 'backlog' : status} className={inspectorIconSlot} />
            <span className="flex min-w-0 flex-1 flex-col gap-1">
              <span className="truncate text-[13.5px] font-medium leading-snug" title={title}>{title}</span>
              <span className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
                {type && <>
                  <span aria-hidden="true"><TicketTypeIcon type={type} /></span>
                  <span className="shrink-0">{type === 'epic' ? '史诗' : ticketTypeLabels[type]}</span>·
                </>}
                <span className="truncate font-mono">{key}</span>
                {relation && <span className="truncate">· {relation}</span>}
                {review && <span className="shrink-0">· 待验收</span>}
              </span>
            </span>
          </button>
          {evidence && <button type="button" aria-label={`查看 ${key} 的验收证据`} title="查看验收证据"
            className="grid size-11 shrink-0 place-items-center text-muted-foreground hover:text-foreground active:text-primary"
            onClick={() => pushSidePanel({ view: 'ticket', ticketKey: key, generation })}>
            <FileText className="size-4" aria-hidden="true" />
          </button>}
        </li>;
      })}</InspectorRows>
    </div>)}</div>
  </InspectorSection>;
}

function ExecutionAcceptanceSection({ ticket, artifacts, generation }: { ticket: Ticket; artifacts: TicketArtifact[]; generation: number }) {
  const { acceptance, evidence } = inspectorPreviews(ticket, artifacts);
  if (!acceptance.length && !evidence.length) return null;
  const passed = (ticket.ac ?? []).filter(item => item.status === 'passed').length;
  return <section aria-label="验收条目" className="mt-7 min-w-0 space-y-3 text-sm leading-6">
    <header className="flex items-center gap-2">
      <h4 className="text-xs font-medium text-muted-foreground">验收条目</h4>
      <span className="font-mono text-xs tabular-nums text-muted-foreground">{passed}/{ticket.ac?.length ?? 0}</span>
    </header>
    <div className="space-y-3">
      {acceptance.map(card => <AcCard key={card.item.id} ticket={ticket} generation={generation} {...card} />)}
      {evidence.length > 0 && <EvidenceGallery items={evidence} thumbnailGrid ariaLabel="验收条目证据" />}
    </div>
  </section>;
}

export function TicketDescriptionSection({ ticket, api, generation, offline }: { ticket: Ticket; api: WorkspaceBridge; generation: number; offline?: OfflineOwner }) {
  const enrichment = ticket.human_input ? ticket.meta?.enrichment : undefined;
  const pending = enrichment?.status === 'pending';
  const failure = enrichment?.status === 'failed' ? enrichment.error : undefined;
  const execution = !canPlanTicket(ticket.type);
  const { artifacts, files } = useTicketArtifacts(api.ticket, generation, ticket, execution && !offline);
  if (ticket.type === 'epic' || ticket.type === 'story') {
    return <StructuredTicketDescription ticket={ticket} api={api} generation={generation} offline={!!offline} pending={pending} failure={failure} />;
  }
  const hasDescription = pending || failure || !!ticket.description?.trim();
  if (!hasDescription && !execution) return null;
  return <>
    {hasDescription && <section aria-label={ticket.human_input ? '补充细节' : '描述'} className="mt-7 min-w-0 space-y-2 text-sm leading-6">
      {ticket.human_input && <h4 className="text-xs font-medium text-muted-foreground">补充细节</h4>}
      {pending && <p role="status" className="text-xs text-muted-foreground">频道 Bot 正在补全细节…</p>}
      {failure && <p role="status" className="text-xs text-muted-foreground">{failure}</p>}
      {!pending && <TicketDescription ticket={ticket} />}
    </section>}
    {execution && <ExecutionAcceptanceSection ticket={files ? { ...ticket, files } : ticket} artifacts={artifacts} generation={generation} />}
  </>;
}

export function TicketDetailTabs({ ticket, current, setCurrent, discussionCount, sessionCount, offline }: {
  ticket: Ticket; current: DetailTab; setCurrent: (tab: DetailTab) => void; sessionCount: number; discussionCount: number; offline?: boolean;
}) {
  const parentKey = ticket.story_key;
  const tabs: { id: DetailTab; label: string; count?: number }[] = [
    { id: 'discussion', label: '讨论', count: parentKey ? undefined : discussionCount },
    { id: 'sessions', label: '会话', count: parentKey ? undefined : sessionCount },
    { id: 'verification', label: '测试' },
    { id: 'changes', label: '变更' },
    { id: 'attachments', label: '附件' },
    { id: 'related', label: '相关单据' },
  ];
  return <section aria-label="单据详情分页" className="mt-7 flex min-w-0 flex-col">
    <div role="tablist" aria-label="详情分页" className="flex min-w-0 overflow-x-auto">
      {tabs.map((tab, index) => <button key={tab.id} id={`ticket-${ticket.key}-${tab.id}`} type="button" role="tab" aria-selected={current === tab.id}
        aria-controls={`ticket-${ticket.key}-${tab.id}-panel`} tabIndex={current === tab.id ? 0 : -1}
        className={cn('relative h-10 shrink-0 px-1.5 text-[13px] font-medium after:absolute after:inset-x-1.5 after:bottom-0 after:h-[1.5px] after:bg-transparent', current === tab.id ? 'text-foreground after:bg-primary' : 'text-muted-foreground hover:text-foreground')}
        onClick={() => setCurrent(tab.id)} onKeyDown={event => {
          const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
          if (next === undefined) return;
          event.preventDefault(); setCurrent(tabs[next].id); event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]')[next]?.focus();
        }}>{tab.label}{tab.id === 'verification' && !offline && ciRunning(ticket) && <StatusDot className="ml-1.5 align-middle" tone="running" aria-label="CI 运行中" />}
        {tab.count !== undefined && <span className="ml-1.5 font-mono text-[11px] tabular-nums text-muted-foreground">{tab.count}</span>}</button>)}
    </div>
  </section>;
}
