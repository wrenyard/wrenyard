import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowDownToLine, Check, Copy, Loader2, ShieldAlert, ShieldCheck, ShieldOff, Terminal } from 'lucide-react';
import { cn } from 'cn';
import type {
  PipelineLogChunkEventData,
  PipelineLogsResult,
  PipelineReviewVerdict,
  PipelineRunSummary,
} from '@wrenyard/protocol/pipeline';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { Badge } from '@/renderer/components/ui/badge';
import { Button } from '@/renderer/components/ui/button';
import { StatusLabel } from '@/renderer/components/status-label';
import { parseCiAnsi } from '@/renderer/lib/ci-ansi';
import { copyText, shell } from '@/renderer/lib/desktop';
import { formatElapsedMs } from '@/renderer/lib/format';
import { DEVICE_OFFLINE_NOTICE, requestFailure } from '@/renderer/lib/offline-owner';
import { listen } from '@/renderer/lib/window-events';
import { formatCommandStatus, formatReviewKinds, formatReviewStatus, formatRunPhase, isRunActive } from './model';

const LOG_PAGE_LIMIT = 65_536;

const ANSI_COLORS: Readonly<Record<number, string>> = {
  30: 'text-zinc-500',
  31: 'text-red-400',
  32: 'text-emerald-400',
  33: 'text-amber-400',
  34: 'text-sky-400',
  35: 'text-fuchsia-400',
  36: 'text-cyan-400',
  37: 'text-zinc-200',
  90: 'text-zinc-400',
  91: 'text-red-300',
  92: 'text-emerald-300',
  93: 'text-amber-300',
  94: 'text-sky-300',
  95: 'text-fuchsia-300',
  96: 'text-cyan-300',
  97: 'text-white',
};

const SEVERITY_BADGE: Readonly<Record<string, string>> = {
  critical: 'border-destructive/40 bg-destructive/15 text-destructive',
  high: 'border-destructive/30 bg-destructive/10 text-destructive',
  medium: 'border-warning/40 bg-warning/15 text-warning-foreground',
  low: 'border-border bg-muted text-muted-foreground',
};

interface StreamChunk {
  seq: number;
  offset: number;
  stream: PipelineLogChunkEventData['stream'];
  chunk: string;
}

export interface PipelineLogViewerProps {
  run: PipelineRunSummary;
  api?: WorkspaceBridge;
  offline?: boolean;
}

function ReviewVerdictCard({ verdict }: { verdict: PipelineReviewVerdict }) {
  const status = formatReviewStatus(verdict.status);
  const Icon = verdict.status === 'passed'
    ? ShieldCheck
    : verdict.status === 'skipped'
      ? ShieldOff
      : ShieldAlert;

  return (
    <div
      data-pipeline-review=""
      data-review-status={verdict.status}
      className={cn(
        'rounded-lg border px-3 py-2.5 text-xs',
        verdict.status === 'blocked' || verdict.status === 'failed'
          ? 'border-destructive/30 bg-destructive/5'
          : verdict.status === 'passed'
            ? 'border-success/25 bg-success/5'
            : 'border-border bg-surface-container-low',
      )}
    >
      <div className="flex flex-wrap items-center gap-2">
        <Icon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="font-medium text-foreground">前置审查结论</span>
        <StatusLabel tone={status.tone} label={status.label} />
        {verdict.checks.length > 0 && (
          <span className="text-muted-foreground">({formatReviewKinds(verdict.checks)})</span>
        )}
        {verdict.durationMs !== undefined && (
          <span className="ml-auto font-mono text-[11px] tabular-nums text-muted-foreground">
            {formatElapsedMs(verdict.durationMs)}
          </span>
        )}
      </div>
      {verdict.summary && (
        <p className="mt-1.5 text-foreground/90">{verdict.summary}</p>
      )}
      {(verdict.fromSha || verdict.toSha) && (
        <p className="mt-1 font-mono text-[11px] text-muted-foreground">
          对比范围：{verdict.fromSha?.slice(0, 7) ?? '—'}..{verdict.toSha?.slice(0, 7) ?? '—'}
        </p>
      )}
      {verdict.findings.length > 0 && (
        <ul className="mt-2 space-y-1.5 border-t border-border/60 pt-2">
          {verdict.findings.map((finding, index) => (
            <li key={`${finding.kind}-${finding.rule ?? index}-${index}`} className="flex flex-wrap items-baseline gap-1.5">
              <span
                className={cn(
                  'inline-flex shrink-0 items-center rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase',
                  SEVERITY_BADGE[finding.severity] ?? SEVERITY_BADGE.low,
                )}
              >
                {finding.severity}
              </span>
              <span className="text-[11px] text-muted-foreground">
                {finding.kind === 'security' ? '安全' : '隐私'}
              </span>
              {finding.file && (
                <code className="font-mono text-[11px] text-foreground/80">
                  {finding.file}{finding.line ? `:${finding.line}` : ''}
                </code>
              )}
              {finding.rule && (
                <code className="font-mono text-[10px] text-muted-foreground">[{finding.rule}]</code>
              )}
              <span className="text-foreground">{finding.summary}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

export function PipelineLogViewer({ run, api = shell, offline = false }: PipelineLogViewerProps) {
  const active = isRunActive(run.status);
  const [content, setContent] = useState('');
  const [nextOffset, setNextOffset] = useState(0);
  const [eof, setEof] = useState(false);
  const [truncated, setTruncated] = useState(false);
  const [review, setReview] = useState<PipelineReviewVerdict | undefined>(run.review);
  const [streamChunks, setStreamChunks] = useState<StreamChunk[]>([]);
  const [loading, setLoading] = useState(!offline);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [autoFollow, setAutoFollow] = useState(true);
  const scrollerRef = useRef<HTMLDivElement>(null);
  const nextOffsetRef = useRef(0);
  const wasActiveRef = useRef(active);

  useEffect(() => {
    setReview(current => current ?? run.review);
  }, [run.review]);

  const applyPage = useCallback((page: PipelineLogsResult, replace: boolean) => {
    nextOffsetRef.current = page.nextOffset;
    setNextOffset(page.nextOffset);
    setEof(page.eof);
    setTruncated(prev => (replace ? page.truncated : prev || page.truncated));
    if (page.review) setReview(page.review);
    setContent(prev => (replace ? page.content : prev + page.content));
    setStreamChunks(prev => prev.filter(item => item.offset >= page.nextOffset));
  }, []);

  // Initial log slice load on mount / run switch.
  useEffect(() => {
    if (offline) {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setError(null);
    setContent('');
    setStreamChunks([]);
    setNextOffset(0);
    nextOffsetRef.current = 0;
    setEof(false);
    setTruncated(false);
    setReview(run.review);

    void api.pipeline
      .logs(
        {
          runId: run.runId,
          project: run.project,
          pipelineId: run.pipelineId,
          offset: 0,
          limit: LOG_PAGE_LIMIT,
        },
        controller.signal,
      )
      .then(page => {
        if (controller.signal.aborted) return;
        applyPage(page, true);
        setLoading(false);
      })
      .catch(err => {
        if (controller.signal.aborted) return;
        setError(requestFailure(err, '读取日志失败：'));
        setLoading(false);
      });

    return () => controller.abort();
  }, [api, offline, run.runId, run.project, run.pipelineId, applyPage]);

  // Listen to live SSE log chunks while viewing this run.
  useEffect(() => {
    if (offline) return;
    return listen<PipelineLogChunkEventData>('pipeline-log-chunk', event => {
      if (!event || event.runId !== run.runId || !event.chunk) return;
      if (event.offset < nextOffsetRef.current) return;
      setStreamChunks(prev => {
        if (prev.some(item => item.seq === event.seq && item.offset === event.offset)) return prev;
        const next = [...prev, { seq: event.seq, offset: event.offset, stream: event.stream, chunk: event.chunk }];
        next.sort((a, b) => a.offset - b.offset || a.seq - b.seq);
        return next;
      });
    });
  }, [offline, run.runId]);

  const loadMore = useCallback(async () => {
    if (offline || loadingMore) return;
    setLoadingMore(true);
    setError(null);
    try {
      const page = await api.pipeline.logs({
        runId: run.runId,
        project: run.project,
        pipelineId: run.pipelineId,
        offset: nextOffsetRef.current,
        limit: LOG_PAGE_LIMIT,
      });
      applyPage(page, false);
    } catch (err) {
      setError(requestFailure(err, '加载更多日志失败：'));
    } finally {
      setLoadingMore(false);
    }
  }, [api, offline, loadingMore, run.runId, run.project, run.pipelineId, applyPage]);

  // Catch up any remaining log tail when an active run finishes.
  useEffect(() => {
    const previouslyActive = wasActiveRef.current;
    wasActiveRef.current = active;
    if (previouslyActive && !active && !offline) {
      void api.pipeline
        .logs({
          runId: run.runId,
          project: run.project,
          pipelineId: run.pipelineId,
          offset: nextOffsetRef.current,
          limit: LOG_PAGE_LIMIT,
        })
        .then(page => applyPage(page, false))
        .catch(() => undefined);
    }
  }, [active, offline, api, run.runId, run.project, run.pipelineId, applyPage]);

  const fullText = useMemo(
    () => (streamChunks.length ? content + streamChunks.map(item => item.chunk).join('') : content),
    [content, streamChunks],
  );

  const ansiSpans = useMemo(() => {
    if (!fullText) return [];
    return parseCiAnsi([{ s: 'out', d: fullText }]);
  }, [fullText]);

  const scrollToBottom = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    setAutoFollow(true);
  }, []);

  useEffect(() => {
    if (!autoFollow) return;
    const el = scrollerRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [fullText, autoFollow]);

  const handleScroll = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setAutoFollow(distanceFromBottom <= 24);
  }, []);

  const handleCopy = useCallback(() => {
    void copyText(fullText).then(
      () => {
        setCopied(true);
        setTimeout(() => setCopied(false), 1500);
      },
      () => undefined,
    );
  }, [fullText]);

  const phaseLabel = formatRunPhase(run.phase);
  const commandStatusLabel = formatCommandStatus(run.commandStatus);
  const hasCheckoutMeta = Boolean(
    run.worktreeId || run.checkoutBranch || run.checkoutRef || run.checkoutSha || phaseLabel || commandStatusLabel,
  );

  return (
    <div data-pipeline-run-detail={run.runId} className="space-y-2.5 border-t border-border/60 bg-surface-container-low/40 px-3 py-3">
      {hasCheckoutMeta && (
        <dl
          data-pipeline-run-checkout=""
          className="flex flex-wrap items-center gap-x-4 gap-y-1.5 rounded-md border border-border/70 bg-surface-shell/60 px-3 py-2 text-[11px]"
        >
          {phaseLabel && (
            <div className="flex items-center gap-1">
              <dt className="text-muted-foreground">阶段:</dt>
              <dd className="font-medium text-foreground">{phaseLabel}</dd>
            </div>
          )}
          {run.worktreeId && (
            <div className="flex items-center gap-1">
              <dt className="text-muted-foreground">Worktree:</dt>
              <dd className="font-mono text-foreground">{run.worktreeId}</dd>
            </div>
          )}
          {run.checkoutBranch && (
            <div className="flex items-center gap-1">
              <dt className="text-muted-foreground">签出分支:</dt>
              <dd className="font-mono text-foreground">{run.checkoutBranch}</dd>
            </div>
          )}
          {run.checkoutRef && (
            <div className="flex items-center gap-1">
              <dt className="text-muted-foreground">基准 Ref:</dt>
              <dd className="font-mono text-foreground">{run.checkoutRef}</dd>
            </div>
          )}
          {run.checkoutSha && (
            <div className="flex items-center gap-1">
              <dt className="text-muted-foreground">签出 SHA:</dt>
              <dd className="font-mono text-foreground">{run.checkoutSha.slice(0, 12)}</dd>
            </div>
          )}
          {commandStatusLabel && (
            <div className="flex items-center gap-1">
              <dt className="text-muted-foreground">命令结果:</dt>
              <dd className="font-medium text-foreground">{commandStatusLabel}</dd>
            </div>
          )}
        </dl>
      )}

      {review && <ReviewVerdictCard verdict={review} />}

      {run.error && (
        <div role="alert" className="rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {run.error}
        </div>
      )}

      {run.cleanupError && (
        <div
          role="alert"
          data-pipeline-cleanup-error=""
          className="rounded-md border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-700 dark:text-amber-300"
        >
          工作区清理异常：{run.cleanupError}
        </div>
      )}

      {offline ? (
        <p role="status" className="rounded-md border border-border bg-surface-shell px-3 py-2.5 text-xs text-muted-foreground">
          {DEVICE_OFFLINE_NOTICE}
        </p>
      ) : (
        <div className="overflow-hidden rounded-lg border border-border bg-zinc-950 text-zinc-100">
          <div className="flex flex-wrap items-center gap-2 border-b border-zinc-800 bg-zinc-900/90 px-3 py-1.5 text-[11px] text-zinc-400">
            <Terminal className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="font-medium text-zinc-200">控制台日志</span>
            {active ? (
              <span className="inline-flex items-center gap-1 text-emerald-400" data-log-streaming="true">
                <span className="size-1.5 animate-pulse rounded-full bg-emerald-400" aria-hidden="true" />
                实时流式输出中
              </span>
            ) : loading ? (
              <span className="inline-flex items-center gap-1">
                <Loader2 className="size-3 animate-spin" aria-hidden="true" />
                正在加载…
              </span>
            ) : eof ? (
              <span>已加载全部日志</span>
            ) : (
              <span>已加载 {nextOffset} 字节</span>
            )}
            {truncated && (
              <Badge variant="outline" className="border-zinc-700 px-1.5 py-0 text-[10px] text-amber-300">
                分段读取
              </Badge>
            )}
            <div className="ml-auto flex items-center gap-1">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label="复制日志"
                title="复制日志"
                disabled={!fullText}
                className="h-6 gap-1 px-2 text-[11px] text-zinc-300 hover:bg-zinc-800 hover:text-white"
                onClick={handleCopy}
              >
                {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
                <span>{copied ? '已复制' : '复制'}</span>
              </Button>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                aria-label="跳转底部"
                title="跳转底部"
                className="h-6 gap-1 px-2 text-[11px] text-zinc-300 hover:bg-zinc-800 hover:text-white"
                onClick={scrollToBottom}
              >
                <ArrowDownToLine className="size-3" />
                <span>跳转底部</span>
              </Button>
            </div>
          </div>

          {error && (
            <div role="alert" className="border-b border-destructive/30 bg-destructive/15 px-3 py-2 text-xs text-red-200">
              {error}
            </div>
          )}

          <div
            ref={scrollerRef}
            data-pipeline-log-console=""
            onScroll={handleScroll}
            className="max-h-80 min-h-24 overflow-auto px-3 py-2.5 font-mono text-xs leading-relaxed"
          >
            {loading ? (
              <p className="text-zinc-400">正在读取日志…</p>
            ) : ansiSpans.length > 0 ? (
              <pre className="whitespace-pre-wrap break-words font-mono">
                {ansiSpans.map((span, index) => (
                  <span
                    key={index}
                    className={cn(
                      span.color !== undefined && ANSI_COLORS[span.color],
                      span.bold && 'font-semibold',
                      span.dim && 'opacity-70',
                    )}
                  >
                    {span.text}
                  </span>
                ))}
              </pre>
            ) : (
              <p className="text-zinc-500">{active ? '等待日志输出…' : '本次运行没有日志输出'}</p>
            )}
          </div>

          {!loading && !eof && (
            <div className="flex items-center justify-between border-t border-zinc-800 bg-zinc-900/80 px-3 py-1.5">
              <span className="text-[11px] text-zinc-400">还有更多日志可按 offset 继续加载</span>
              <Button
                type="button"
                variant="ghost"
                size="xs"
                data-action="load-more-logs"
                disabled={loadingMore}
                className="h-6 gap-1 px-2 text-[11px] text-zinc-200 hover:bg-zinc-800 hover:text-white"
                onClick={() => void loadMore()}
              >
                {loadingMore && <Loader2 className="size-3 animate-spin" />}
                <span>{loadingMore ? '加载中…' : '加载更多日志'}</span>
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
