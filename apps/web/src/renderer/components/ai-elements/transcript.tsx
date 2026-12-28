import { Brain, Check, ChevronRight, CircleAlert, Copy, FilePen, FileText, Image, Search, SquareTerminal, Wrench } from 'lucide-react';
import { createContext, memo, useContext, useMemo, useState, type ReactNode } from 'react';
import { useQueries, useQuery } from '@tanstack/react-query';
import { cn } from 'cn';
import { ticketPreviewUrl } from '../../../ticket-evidence';
import { copyText } from '../../lib/desktop';
import { ticketDetailQuery } from '../../lib/ticket-queries';
import { useTicketArtifacts } from '../../pages/tickets/EvidenceGallery';
import { InlineTicketMedia } from '../../pages/tickets/TicketAttachmentMedia';
import { fileChangePreview, fileDetail } from '../../pages/tickets/transcript-diff';
import { liveStatusTitle, toolTitle, unitTitle, workLabel, type ToolRun, type TranscriptBlock, type WorkUnit } from '../../pages/tickets/transcript-blocks';
import type { TranscriptTarget } from '../../pages/tickets/use-transcript-stream';
import { originalThought, originalToolImages, type TraceStep } from '../../pages/tickets/transcript-model';
import { AppMarkdown } from '../app-markdown';
import { DiffLines } from '../diff-lines';
import { StatusDot } from '../status-label';
import { Button } from '../ui/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '../ui/collapsible';

const disclosure = 'group max-w-full rounded-md text-left text-muted-foreground hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring';
const iconSlot = 'flex size-3.5 shrink-0 items-center justify-center';
const branchIndent = 'ml-[7px] border-l border-border pl-3.5';

function rowLayout(compact: boolean) {
  return cn('flex min-w-0 items-center gap-2 text-xs', compact ? 'h-9' : 'h-8');
}

export function TranscriptRunning({ compact }: { compact: boolean }) {
  return <p role="status" className={cn(rowLayout(compact), 'font-medium text-muted-foreground')}>
    <span className={iconSlot}><StatusDot tone="running" /></span>
    <span>正在工作…</span>
  </p>;
}

function Chevron() {
  return <ChevronRight aria-hidden="true" className="size-3.5 shrink-0 group-aria-expanded:rotate-90" />;
}

export function TranscriptCopy({ value, label, title = label }: { value: string; label: string; title?: string }) {
  const [copied, setCopied] = useState(false);
  return <Button variant="ghost" size="icon-sm" type="button" className="shrink-0" aria-label={label} title={title}
    onClick={() => void copyText(value).then(() => setCopied(true), () => setCopied(false))} onBlur={() => setCopied(false)}>
    {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
  </Button>;
}

export function TranscriptNotice({ children }: { children: ReactNode }) {
  return <p className="flex select-text items-start gap-2 whitespace-pre-wrap break-words rounded-lg bg-surface-container-low px-3 py-2 text-xs text-destructive">
    <CircleAlert aria-hidden="true" className="mt-px size-3.5 shrink-0" />{children}
  </p>;
}

export const TranscriptSource = createContext<TranscriptTarget | undefined>(undefined);

type ThoughtProps = { thought: NonNullable<WorkUnit['thought']>; live: boolean; compact: boolean };

function ThoughtLine(props: ThoughtProps) {
  const source = useContext(TranscriptSource);
  if (source && props.thought.clipped) return <ClippedThought {...props} source={source} />;
  return <ThoughtDisclosure {...props} />;
}

function ClippedThought({ source, ...props }: ThoughtProps & { source: TranscriptTarget }) {
  const { api, generation, ticketKey, sessionId } = source;
  const { thought } = props;
  const [open, setOpen] = useState(false);
  const clipped = thought.clipped!;
  const offsets = [...new Set(clipped.map(part => part.offset))];
  const originals = useQueries({ queries: offsets.map(offset => ({
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'thought', sessionId, offset],
    enabled: open && !thought.thinking,
    staleTime: Infinity, retry: false,
    queryFn: async () => {
      const page = await api.ticket.session.events({ key: ticketKey, sessionId, cursor: offset, direction: 'forward', view: 'raw', limit: 1 });
      return page.offsets[0] === offset ? page.events[0] : null;
    },
  })) });
  // Replace from the end so earlier ranges still refer to the projected text.
  let text = thought.text;
  for (const part of clipped.toReversed()) {
    const event = originals[offsets.indexOf(part.offset)].data;
    const full = event && originalThought(event, part.index);
    if (full) text = text.slice(0, part.start) + full + text.slice(part.end);
  }
  return <ThoughtDisclosure {...props} thought={{ ...thought, text }} onOpenChange={setOpen} />;
}

function ThoughtDisclosure({ thought, live, compact, onOpenChange }: ThoughtProps & { onOpenChange?: (open: boolean) => void }) {
  const thinking = thought.thinking && live;
  return <Collapsible onOpenChange={onOpenChange}>
    <CollapsibleTrigger className={cn(disclosure, rowLayout(compact))}>
      <span className={iconSlot}>
        {thinking ? <StatusDot tone="running" /> : <Brain aria-hidden="true" className="size-full" />}
      </span>
      <span className="truncate tabular-nums">{thinking ? '正在思考…' : `思考了 ${Array.from(thought.text).length.toLocaleString('zh-CN')} 字`}</span>
      <Chevron />
    </CollapsibleTrigger>
    <CollapsibleContent>
      <div className={cn(branchIndent, 'mt-1 max-h-80 overflow-y-auto')}>
        <AppMarkdown className="text-[13px] leading-6 text-muted-foreground">{thought.text}</AppMarkdown>
      </div>
    </CollapsibleContent>
  </Collapsible>;
}

const previewLineLimit = 200;

function ToolDetail({ label, value, copyLabel = `复制工具${label}`, onShowAll, children }: {
  label: string; value: string; copyLabel?: string; onShowAll?: () => void; children: ReactNode;
}) {
  return <div className="min-w-0">
    <div className="flex h-7 items-center justify-between text-[11px] text-muted-foreground">
      <span>{label}</span><TranscriptCopy value={value} label={copyLabel} />
    </div>
    {children}
    {onShowAll && <Button variant="ghost" size="sm" type="button" onClick={onShowAll}>显示全部</Button>}
  </div>;
}

function ToolCode({ value, output = false, failed = false }: { value: string; output?: boolean; failed?: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const lines = output ? value.split('\n') : [];
  const truncated = !expanded && lines.length > previewLineLimit;
  const label = output ? '输出' : '参数';
  return <ToolDetail label={label} value={value} onShowAll={truncated ? () => setExpanded(true) : undefined}>
    <pre aria-label={`工具${label}`} className={cn('max-h-64 overflow-auto whitespace-pre-wrap break-all rounded-lg bg-surface-container p-2.5 font-mono text-[11px] leading-5',
      failed && 'border border-border')}>{truncated ? lines.slice(0, previewLineLimit).join('\n') : value}</pre>
  </ToolDetail>;
}

function ToolFileChange({ step }: { step: TraceStep }) {
  const preview = useMemo(() => fileChangePreview(step), [step]);
  const [expanded, setExpanded] = useState(false);
  const failedEdit = step.name === 'edit' && step.status === 'error';
  if (!preview) return <>
    {failedEdit && <p className="text-xs text-muted-foreground">未生效的修改</p>}
    {step.input && <ToolCode value={step.input} />}
  </>;

  const label = step.name === 'write' ? '写入内容' : failedEdit ? '未生效的修改' : '文件改动';
  const copyLabel = step.name === 'write' ? '复制写入内容' : preview.copy === step.patch ? '复制补丁' : '复制工具参数';
  const lineCount = expanded ? preview.lines.length : Math.min(preview.lines.length, previewLineLimit);
  return <ToolDetail label={label} value={preview.copy} copyLabel={copyLabel}
    onShowAll={lineCount < preview.lines.length ? () => setExpanded(true) : undefined}>
    <div className="rounded-lg border border-border bg-background">
      <DiffLines role="region" aria-label="文件改动 Diff" tabIndex={0} lines={preview.lines.slice(0, lineCount)}
        gap={<TranscriptDivider>⋯</TranscriptDivider>} className="max-h-80 overflow-y-auto rounded-lg" />
      {preview.truncation.length > 0 && <p className="border-t border-border px-2 text-[11px] text-muted-foreground">{preview.truncation.join(' ')}</p>}
    </div>
  </ToolDetail>;
}

function ToolEvidence({ source, uri, hasPreview }: { source: TranscriptTarget; uri: string; hasPreview: boolean }) {
  const { api, generation, ticketKey } = source;
  const key = /^state:\/\/evidence\/([^/]+)\//.exec(uri)?.[1] ?? ticketKey;
  const ticket = useQuery(ticketDetailQuery(api.ticket, generation, key));
  const file = ticket.data?.files?.find(item => item.uri === uri || item.id === uri);
  const { artifacts, loading } = useTicketArtifacts(api.ticket, generation, ticket.data, !file);
  const artifact = artifacts.find(item => item.uri === uri) ?? ticket.data?.comments?.flatMap(comment => comment.evidence ?? []).find(item => item.uri === uri);
  const sha256 = file?.sha256 ?? artifact?.sha256;
  const video = file ? file.mime.startsWith('video/') : artifact?.kind === 'video';
  // A video result can also include a frame or contact sheet. Keep both, but show a still only once.
  if (hasPreview && !video) return null;
  if (ticket.isLoading || loading) return <span role="status">正在读取证据…</span>;
  if (!sha256 || file?.expired || (file && !video && !file.mime.startsWith('image/'))) return <span role="status">证据无法读取</span>;
  return <InlineTicketMedia source={ticketPreviewUrl(key, { sha256 })} label={file?.name ?? uri.split('/').at(-1)!} video={video} />;
}

function ToolMedia({ step, source }: { step: TraceStep; source: TranscriptTarget }) {
  const { api, generation, ticketKey, sessionId } = source;
  const { resultOffset } = step;
  const images = useQuery({
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'tool-images', sessionId, resultOffset, step.id],
    enabled: !!step.hasImage && resultOffset !== undefined,
    staleTime: Infinity, retry: false,
    queryFn: async () => {
      const page = await api.ticket.session.events({ key: ticketKey, sessionId, cursor: resultOffset, direction: 'forward', view: 'raw', limit: 1 });
      return page.offsets[0] === resultOffset ? originalToolImages(page.events[0], step.id) : [];
    },
  });
  const previews = images.data ?? [];
  const refs = step.mediaRefs ?? [];
  const hasPreview = images.isLoading || previews.length > 0;
  return <div data-lightbox-root="" className="flex flex-wrap items-start gap-2 text-xs text-muted-foreground">
    {images.isLoading && <span role="status">正在读取图片…</span>}
    {step.hasImage && !hasPreview && !refs.length && <span role="status">图片无法读取</span>}
    {previews.map((src, index) => <InlineTicketMedia key={index} source={src} label={step.summary || `图片 ${index + 1}`} />)}
    {refs.map((uri, index) => <ToolEvidence key={uri} uri={uri} source={source} hasPreview={hasPreview && step.name === 'evidence_view' && index === 0} />)}
  </div>;
}

const toolIcons = new Map([
  ['bash', SquareTerminal], ['read', FileText], ['edit', FilePen], ['write', FilePen],
  ['grep', Search], ['find', Search], ['ls', Search], ['evidence_view', Image],
]);

const ToolRow = memo(function ToolRow({ step, compact, live }: { step: TraceStep; compact: boolean; live: boolean }) {
  const source = useContext(TranscriptSource);
  const Icon = toolIcons.get(step.name) ?? Wrench;
  const failed = step.status === 'error';
  const path = step.fileArgs?.path ?? step.fileArgs?.file_path ?? step.fileArgs?.filePath ?? step.fileArgs?.FilePath ?? step.fileArgs?.Path ?? step.fileArgs?.TargetFile;
  const detail = fileDetail(step);
  return <Collapsible>
    <CollapsibleTrigger className={cn(disclosure, rowLayout(compact), 'w-full')}>
      <Icon aria-hidden="true" className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate" title={typeof path === 'string' ? path : undefined}>{toolTitle(step)}</span>
      {detail && <span className="shrink-0 font-mono tabular-nums">{typeof detail === 'string' ? detail : <>
        <span className="text-success">+{detail.added}</span>{' '}<span className="text-destructive">-{detail.removed}</span>
      </>}</span>}
      {failed && <span className="shrink-0 text-destructive">失败</span>}
      {failed ? <StatusDot tone="danger" /> : live && step.status === 'running' && <StatusDot aria-label="执行中" tone="running" />}
      <Chevron />
    </CollapsibleTrigger>
    <CollapsibleContent>
      <div className="space-y-2 pb-2 pl-[22px]">
        {step.name === 'edit' || step.name === 'write' ? <ToolFileChange step={step} /> : step.input && <ToolCode value={step.input} />}
        {(step.hasImage || step.mediaRefs) && source && <ToolMedia step={step} source={source} />}
        {step.output && <ToolCode value={step.output} output failed={failed} />}
      </div>
    </CollapsibleContent>
  </Collapsible>;
}, (a, b) => a.compact === b.compact && a.live === b.live && (a.step === b.step || JSON.stringify(a.step) === JSON.stringify(b.step)));

function ToolGroup({ run, compact, live }: { run: ToolRun; compact: boolean; live: boolean }) {
  const [open, setOpen] = useState(false);
  const showStatus = live && !open;
  const failed = run.units.reduce((sum, unit) => sum + unit.steps.filter(step => step.status === 'error').length, 0);
  return <Collapsible open={open} onOpenChange={setOpen}>
    <CollapsibleTrigger className={cn(disclosure, rowLayout(compact))}>
      <Chevron />
      <span className={cn('truncate', showStatus && 'transcript-live-title')}>
        {showStatus ? liveStatusTitle(run) : workLabel(run, live)}
      </span>
      {failed > 0 && <span className="shrink-0 text-destructive">{failed} 失败</span>}
    </CollapsibleTrigger>
    <CollapsibleContent><div className={branchIndent}>{run.units.map(unit => unit.thought && !unit.steps.length ? (
      <ThoughtLine key={unit.key} thought={unit.thought} live={live} compact={compact} />
    ) : (
      <Collapsible key={unit.key}>
        <CollapsibleTrigger className={cn(disclosure, rowLayout(compact))}>
          <Chevron /><span className="truncate">{unitTitle(unit.steps)}</span>
        </CollapsibleTrigger>
        <CollapsibleContent><div className={branchIndent}>
          {unit.thought && <ThoughtLine thought={unit.thought} live={live} compact={compact} />}
          {unit.steps.map(step => <ToolRow key={step.id} step={step} compact={compact} live={live} />)}
        </div></CollapsibleContent>
      </Collapsible>
    ))}</div></CollapsibleContent>
  </Collapsible>;
}

function TranscriptTime({ timestamp, className }: { timestamp: number; className?: string }) {
  const date = new Date(timestamp);
  return <time dateTime={date.toISOString()} title={date.toLocaleString()} className={cn('text-[11px] tabular-nums text-muted-foreground', className)}>
    {date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}
  </time>;
}

export function TranscriptDivider({ children }: { children: ReactNode }) {
  return <div className="flex items-center justify-center gap-3 text-[11px] text-muted-foreground before:h-px before:flex-1 before:bg-border/60 after:h-px after:flex-1 after:bg-border/60">
    {children}
  </div>;
}

interface TurnProps { block: TranscriptBlock; compact: boolean; newTime: boolean; live: boolean }

export const TranscriptTurn = memo(function TranscriptTurn({ block, compact, newTime, live }: TurnProps) {
  const { timestamp } = block;
  if (block.kind === 'interrupted') {
    const label = block.resumed || live ? '会话已中断并续跑' : '会话已停止';
    return <li data-slot="interrupted" data-message-offset={block.key} className="min-w-0">
      <div role="status"><TranscriptDivider>{label}</TranscriptDivider></div>
    </li>;
  }
  return <li data-slot={block.kind === 'tools' ? 'tool-run' : 'message'} data-message-offset={block.key} className="min-w-0 space-y-2">
    {newTime && timestamp !== undefined && <TranscriptDivider><TranscriptTime timestamp={timestamp} /></TranscriptDivider>}
    {block.kind === 'tools' ? <article aria-label="工具调用" className="min-w-0 space-y-2">
      <ToolGroup run={block} compact={compact} live={live} />
      {block.errors.map(({ key, error }) => <TranscriptNotice key={key}>{error}</TranscriptNotice>)}
    </article> : block.message.role === 'user' ? <article aria-label="用户消息" tabIndex={timestamp !== undefined && !compact ? 0 : undefined}
      className={cn('group ml-auto w-fit min-w-0 rounded-lg text-sm focus-visible:outline-ring', compact ? 'max-w-[90%]' : 'max-w-[85%]')}>
      <div className="rounded-lg rounded-br-md bg-surface-container-high px-3.5 py-2.5"><AppMarkdown>{block.message.text}</AppMarkdown></div>
      {timestamp !== undefined && <TranscriptTime timestamp={timestamp} className={cn('mt-1 block text-right',
        !compact && 'opacity-0 group-hover:opacity-100 group-focus-within:opacity-100')} />}
    </article> : <article aria-label="助手消息" className="min-w-0 space-y-2 text-sm leading-6">
      {block.message.text && <AppMarkdown>{block.message.text}</AppMarkdown>}
      {block.message.error && <TranscriptNotice>{block.message.error}</TranscriptNotice>}
    </article>}
  </li>;
}, (a, b) => a.compact === b.compact && a.newTime === b.newTime && a.live === b.live &&
  (a.block === b.block || JSON.stringify(a.block) === JSON.stringify(b.block)));
