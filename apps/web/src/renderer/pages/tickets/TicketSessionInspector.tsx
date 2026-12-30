import { ArrowDown, Loader2 } from 'lucide-react';
import { skipToken, useQuery } from '@tanstack/react-query';
import type { WorkspaceResult } from '../../../workspace-bridge';
import { ticketDetailQuery } from '../../lib/ticket-queries';
import { useTicketOffline } from '../../lib/queries';
import { cn } from 'cn';
import { useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { TranscriptCopy, TranscriptDivider, TranscriptRunning, TranscriptSource, TranscriptTurn } from '../../components/ai-elements/transcript';
import { ClientIcon } from '../../components/ClientIcon';
import { StatusLabel } from '../../components/status-label';
import { Button } from '../../components/ui/button';
import { useShellLayout } from '../../lib/layout';
import { compactModelLabel, useFormattedModelParts } from '../../lib/model-display';
import { requestFailure } from '../../lib/offline-owner';
import { extractLatestPlanSteps, ticketSessionStatuses } from '@wrenyard/protocol/common';
import { manualPromptQuery, sessionTitle } from './session-title';
import { countNewContent, transcriptBlocks } from './transcript-blocks';
import { normalizeTranscript } from './transcript-model';
import { anchorAfterPrepend, isNearBottom } from './transcript-scroll';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';
import { sessionTone } from './TicketSessionCard';
import { TranscriptPlanBar } from './TranscriptPlanBar';
import { useTranscriptStream, type TranscriptTarget } from './use-transcript-stream';

const startMargin = 600;

export function TranscriptHeading(target: TranscriptTarget) {
  const { api, generation, ticketKey, sessionId } = target;
  const offline = useTicketOffline(ticketKey);
  const ticket = useQuery({ ...ticketDetailQuery(api.ticket, generation, ticketKey), enabled: !offline });
  // The inspector owns the session list poll, including changes from coding to rework.
  const sessions = useQuery<WorkspaceResult<'ticket.session.list'>>({ queryKey: ['workspace', generation, 'ticket', ticketKey, 'sessions'], queryFn: skipToken });
  const session = (sessions.data ?? ticket.data?.sessions)?.find(item => item.sessionId === sessionId);
  const prompt = useQuery(manualPromptQuery(target, !offline && session?.kind === 'manual')).data;
  const title = session ? sessionTitle(session, ticket.data?.title, prompt) : ticket.data?.title || '单据会话';
  return <span className="block truncate text-sm font-medium" title={title}>{title}</span>;
}

export function TicketSessionInspector(target: TranscriptTarget) {
  return <Transcript key={JSON.stringify([target.generation, target.ticketKey, target.sessionId])} {...target} />;
}

function Transcript(target: TranscriptTarget) {
  const compact = useShellLayout() === 'compact';
  const { window, session, running, tail, loadOlder, olderPending, olderError, liveError, liveUpdate, offline } = useTranscriptStream(target);
  const blocks = useMemo(() => transcriptBlocks(normalizeTranscript(window?.events ?? [], window?.offsets)), [window?.events, window?.offsets]);
  const planSteps = useMemo(() => extractLatestPlanSteps(window?.events ?? []), [window?.events]);
  const viewport = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  const initialPosition = useRef(false);
  const stick = useRef(true);
  const lastScroll = useRef(0);
  const anchor = useRef<{ scrollTop: number; scrollHeight: number; element?: Element; top?: number }>(null);
  const previous = useRef({ blocks, liveUpdate });
  const [unseen, setUnseen] = useState(0);
  const [away, setAway] = useState(false);
  const ready = window !== undefined;
  const atStart = window?.atStart;

  function goToBottom(el: HTMLDivElement) {
    el.scrollTop = el.scrollHeight;
    lastScroll.current = el.scrollTop;
  }

  function requestOlder(retry = false) {
    if (!initialPosition.current || (!retry && olderError)) return;
    void loadOlder(() => {
      const el = viewport.current;
      if (!el) return;
      const edge = el.getBoundingClientRect().top;
      const element = [...el.querySelectorAll('[data-message-offset] > article')].find(row => row.getBoundingClientRect().bottom > edge);
      anchor.current = { scrollTop: el.scrollTop, scrollHeight: el.scrollHeight, element, top: element?.getBoundingClientRect().top };
    });
  }

  const nearStart = useEffectEvent(() => {
    const el = viewport.current;
    if (el && (!isNearBottom(el) || el.scrollHeight <= el.clientHeight)) requestOlder();
  });

  useLayoutEffect(() => {
    const el = viewport.current;
    if (!ready || !el) return;
    const snapshot = anchor.current;
    anchor.current = null;
    if (!initialPosition.current || (stick.current && !snapshot)) {
      goToBottom(el);
      initialPosition.current = true;
    } else if (snapshot) {
      el.scrollTop = snapshot.element?.isConnected && snapshot.top !== undefined
        ? snapshot.scrollTop + snapshot.element.getBoundingClientRect().top - snapshot.top
        : anchorAfterPrepend(snapshot, el.scrollHeight);
      lastScroll.current = el.scrollTop;
    }
    const prior = previous.current;
    previous.current = { blocks, liveUpdate };
    if (!stick.current && liveUpdate && liveUpdate !== prior.liveUpdate && blocks !== prior.blocks) {
      const added = countNewContent(prior.blocks, blocks, liveUpdate.cursor);
      if (added) setUnseen(count => count + added);
    }
    setAway(!isNearBottom(el, el.clientHeight));
  }, [ready, blocks, liveUpdate, running, atStart]);

  useEffect(() => {
    if (!ready || atStart || !viewport.current || !sentinel.current || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) nearStart();
    }, { root: viewport.current, rootMargin: `${startMargin}px 0px 0px 0px` });
    observer.observe(sentinel.current);
    return () => observer.disconnect();
  }, [ready, atStart]);

  useEffect(() => {
    const el = viewport.current;
    if (ready && !atStart && !olderPending && el && el.clientHeight > 0 && el.scrollHeight <= el.clientHeight) nearStart();
  }, [ready, atStart, olderPending, blocks]);

  useEffect(() => {
    const el = viewport.current;
    if (!ready || !el || !content.current || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => { if (stick.current) goToBottom(el); });
    observer.observe(content.current);
    observer.observe(el);
    return () => observer.disconnect();
  }, [ready]);

  const live = running && !offline;
  const last = blocks.at(-1);
  const activeRun = !live ? -1 : last?.kind === 'tools' ? blocks.length - 1
    : last?.kind === 'message' && last.message.role === 'assistant' && blocks.at(-2)?.kind === 'tools' ? blocks.length - 2 : -1;
  const prompt = useQuery(manualPromptQuery(target, !offline && session?.kind === 'manual')).data;
  const title = session && sessionTitle(session, undefined, prompt);
  const modelParts = useFormattedModelParts(session?.model);
  const modelLabel = modelParts?.label ?? '';
  return <section className="flex h-full min-h-0 min-w-0 flex-col" aria-label="Transcript">
    <header className="flex h-10 shrink-0 items-center gap-2 border-b border-border/60 px-4">
      {session && <>
        <StatusLabel className="shrink-0 text-xs" tone={sessionTone(session.status, !!offline)} label={ticketSessionStatuses[session.status]} />
        <p className="flex min-w-0 flex-1 items-center text-xs text-muted-foreground" title={modelLabel ? `${title} · ${modelLabel}` : title}>
          <span className="min-w-0 shrink truncate">{title}</span>
          {modelParts && (
            <span className="hidden min-w-0 shrink items-center min-[360px]:inline-flex">
              <span aria-hidden="true" className="shrink-0 whitespace-pre"> · </span>
              <ClientIcon client={modelParts.clientId} label={modelParts.clientIcon !== 'unknown' ? modelParts.client : undefined} size={14} className="mr-1 shrink-0" />
              <span className="min-w-0 truncate">{compactModelLabel(modelParts)}</span>
            </span>
          )}
        </p>
      </>}
      {liveError && !offline && <span role="status"><StatusLabel tone="warning" label="连接中断，正在重试" /></span>}
      <div className="ml-auto"><TranscriptCopy value={target.sessionId} label="复制会话 ID" title={target.sessionId} /></div>
    </header>
    <div className="relative flex min-h-0 min-w-0 flex-1 flex-col">
      <div ref={viewport} role="log" aria-label="会话消息" aria-live="polite" className="min-h-0 flex-1 overflow-y-auto overscroll-contain [overflow-anchor:none]"
        onScroll={({ currentTarget: el }) => {
          const upward = el.scrollTop < lastScroll.current;
          lastScroll.current = el.scrollTop;
          stick.current = isNearBottom(el);
          setAway(!isNearBottom(el, el.clientHeight));
          if (stick.current) setUnseen(0);
          if (upward && el.scrollTop <= startMargin) requestOlder();
        }}>
        <div ref={content} className={cn('mx-auto w-full max-w-[760px] space-y-4 py-3', compact ? 'px-3' : 'px-4')}>
          {offline && <OfflineOwnerNotice owner={offline} />}
          {tail.isPending && !offline && <div aria-label="正在读取会话" role="status" className="space-y-3">
            {[60, 85, 40].map(width => <div key={width} className="h-4 rounded-sm bg-surface-container" style={{ width: `${width}%` }} />)}
          </div>}
          {tail.isError && <div role="alert" className="text-sm text-destructive">
            {requestFailure(tail.error, '读取会话失败：')}<Button variant="ghost" size="sm" onClick={() => void tail.refetch()}>重试</Button>
          </div>}
          {ready && <>
            <div ref={sentinel} className="h-px" aria-hidden="true" />
            {atStart ? <div role="status"><TranscriptDivider>已到最早记录</TranscriptDivider></div>
              : <div role="status" className="flex h-8 items-center justify-center gap-1.5 text-xs text-muted-foreground">
                {olderPending && <><Loader2 aria-hidden="true" className="size-3.5 animate-spin" />正在加载更早的记录…</>}
                {olderError && <>加载失败<Button variant="ghost" size="sm" onClick={() => requestOlder(true)}>重试</Button></>}
              </div>}
            {!blocks.length && <p className="py-6 text-center text-sm text-muted-foreground">暂无会话消息</p>}
            <TranscriptSource value={offline ? undefined : target}><ol className="space-y-5">{(() => {
              let previousTime: number | undefined;
              return blocks.map((block, i) => {
                const newTime = block.kind !== 'interrupted' && previousTime !== undefined && block.timestamp !== undefined && block.timestamp - previousTime > 300_000;
                const blockTime = block.kind === 'tools' ? block.endTimestamp : block.timestamp;
                if (blockTime !== undefined) previousTime = blockTime;
                const isLive = block.kind === 'interrupted' ? live && i === blocks.length - 1 : i === activeRun;
                return <TranscriptTurn key={block.key} block={block} compact={compact} newTime={newTime} live={isLive} />;
              });
            })()}</ol></TranscriptSource>
            {live && activeRun < 0 && <TranscriptRunning compact={compact} />}
          </>}
        </div>
      </div>
      {ready && <Button type="button" variant="ghost" tabIndex={unseen || away ? undefined : -1} aria-hidden={!unseen && !away}
        aria-label={unseen ? `${unseen} 条新内容，回到底部` : '回到底部'}
        className={cn('absolute bottom-3 left-1/2 h-8 -translate-x-1/2 border-border bg-popover px-3 text-xs shadow-(--shadow-popover) transition-opacity',
          compact && 'bottom-[calc(12px+env(safe-area-inset-bottom))]', !unseen && !away && 'pointer-events-none opacity-0')}
        onClick={() => {
          const el = viewport.current;
          if (!el) return;
          setUnseen(0);
          stick.current = true;
          goToBottom(el);
          setAway(false);
        }}><ArrowDown aria-hidden="true" />{unseen ? <><span className="font-mono tabular-nums">{unseen}</span> 条新内容</> : '回到底部'}</Button>}
    </div>
    {planSteps.length > 0 && <TranscriptPlanBar steps={planSteps} running={live} compact={compact} />}
  </section>;
}
