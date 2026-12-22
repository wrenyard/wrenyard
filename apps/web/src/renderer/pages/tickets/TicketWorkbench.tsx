import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ChannelCardActionParams } from '@wrenyard/protocol/channel';
import { Activity, Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { copyToClipboard } from '../channels/shell-actions';
import { Pencil, User } from 'lucide-react';
import { canPlanTicket } from '@wrenyard/protocol/common';
import { cn } from 'cn';
import { uploadTicketFiles } from './TicketFilePicker';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { Popover, PopoverContent, PopoverTrigger } from '../../components/ui/popover';
import { Textarea } from '../../components/ui/textarea';
import { backSidePanel, pushSidePanel } from '../../lib/side-panel';
import { useIntentMutation } from './IntentControls';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';
import { TicketReviewCard } from './TicketReviewCard';
import { ProposalDetails } from './ProposalReview';
import { CreateTicketShortcut } from '../board/CreateTicketButton';
import { hasInboxDecision, needsReview } from '../board/model';
import { AncestorPreview } from './AncestorPreview';
import { TicketSubtitle } from './TicketSubtitle';
import { ciRunning, TicketDetailTabs, TicketDescriptionSection, TicketInspector, useTicketThumbnailPrefetch, type SessionReveal } from './TicketDetailTabs';
import { TicketThread, type CiReveal, type ThreadMessage } from './TicketThread';
import { TicketThreadComposer } from './TicketThreadComposer';
import { recordedComments, recordedThread } from './recorded-thread';
import { useDevices, useOfflineOwner, usePendingTicketPatch } from '../../lib/queries';
import { isNodeOffline, offlineOwner, requestFailure } from '../../lib/offline-owner';
import { workspaceChannelsKey } from '../../lib/channel-read';
import { useShellLayout } from '../../lib/layout';
import { isMissingTicket, ticketDetailQuery, useTicketSummaries } from '../../lib/ticket-queries';
import { ticketViewState, type DetailTab } from './workbench-state';

type Ticket = WorkspaceResult<'ticket.get'>;

function mergeThreadMessages(existing: readonly ThreadMessage[], incoming: readonly ThreadMessage[]) {
  const messages = new Map(existing.map(message => [message.id, message]));
  for (const message of incoming) messages.set(message.id, message);
  return [...messages.values()].sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
}
type Props = { api: WorkspaceBridge; generation: number; ticketKey: string; target?: object; children?: ReactNode };

export function TicketBreadcrumb({ api, generation, ticketKey }: Props) {
  const compact = useShellLayout() === 'compact';
  const [open, setOpen] = useState(false);
  const { data: ticket } = useQuery(ticketDetailQuery(api.ticket, generation, ticketKey));
  if (!ticket) return <span className="font-mono text-xs">{ticketKey}</span>;
  const parent = ticket.parent ?? ticket.story_key;
  const ancestors = ticket.ancestors ?? (parent ? [parent] : []);
  const buttonClass = cn('min-w-0 font-mono hover:text-primary active:text-primary',
    compact ? 'inline-flex min-h-11 items-center' : 'pointer-coarse:min-h-11');
  function openAncestor(key: string) {
    setOpen(false);
    pushSidePanel({ view: 'ticket', ticketKey: key, generation });
  }
  const prefix = ancestors.map(key => {
    const button = <button key={key} type="button" data-property="parent" aria-label={`打开父单 ${key}`}
      className={buttonClass} onClick={() => openAncestor(key)}><span className="block truncate">{key}</span></button>;
    return compact ? button : <AncestorPreview key={key} api={api.ticket} generation={generation} ticketKey={key}>{button}</AncestorPreview>;
  });
  if (ticket.project) prefix.unshift(<span key="project" title={ticket.project}
    className={compact && ancestors.length > 0 ? 'wrap-anywhere text-muted-foreground' : 'truncate'}>{ticket.project}</span>);
  const hidden = compact ? prefix.slice(0, -1) : [];
  const visible = compact ? prefix.slice(-1) : prefix;
  return <nav aria-label="单据路径" className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
    {hidden.length > 0 && <>
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger type="button" aria-label="查看上层路径" className="inline-flex size-11 shrink-0 items-center justify-center hover:text-primary active:text-primary">…</PopoverTrigger>
        <PopoverContent align="start" aria-label="上层路径" className="max-h-(--available-height) w-fit min-w-32 max-w-(--available-width) gap-0 overflow-y-auto px-3 py-1 *:shrink-0">
          {hidden}
        </PopoverContent>
      </Popover>
      <span>/</span>
    </>}
    {visible.length > 0 && <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
      {visible.map(item => <Fragment key={item.key}>{item}<span>/</span></Fragment>)}
    </div>}
    <button type="button" aria-label="复制单号" title="复制单号" className={cn(buttonClass, 'text-foreground', !compact && 'shrink-0')}
      onClick={() => void copyToClipboard(ticket.key, '已复制单号').catch(() => undefined)}><span className="truncate">{ticket.key}</span></button>
  </nav>;
}

export function TicketWorkbench({ api, generation, ticketKey, target, children }: Props) {
  const pendingPatch = usePendingTicketPatch();
  const devices = useDevices();
  const detail = useQuery({ ...ticketDetailQuery(api.ticket, generation, ticketKey),
    refetchInterval: ({ state: { data } }) => data && ciRunning(data) && !offlineOwner(data, devices) ? 2000 : false,
  });
  return <>
    {!detail.data && children}
    {detail.isError && isMissingTicket(detail.error) ? <div className="space-y-3 px-5 py-5">
      <p role="status">未找到单据 {ticketKey}</p><button type="button" className="min-h-11 text-sm text-primary hover:underline" onClick={backSidePanel}>返回上一页</button>
    </div> : !detail.data ? <div className="space-y-3 px-5 py-5" role="status">
      {detail.isError ? <p className="text-sm text-destructive">无法读取单据：{detail.error.message}</p> : <><span className="block h-3 w-24 rounded-sm bg-surface-container" /><span className="sr-only">正在读取单据…</span></>}
    </div> : <WorkbenchContent key={`${generation}/${ticketKey}`} target={target} api={api} ticket={{ ...detail.data, ...pendingPatch(ticketKey) }} generation={generation}>
      {children}
      {detail.isError && !isNodeOffline(detail.error) && <p className="mx-5 mt-3 rounded-lg bg-surface-container-low px-3 py-1.5 text-xs text-destructive" role="alert">刷新单据失败：{detail.error.message}</p>}
    </WorkbenchContent>}
  </>;
}

function TicketTitle({ api, generation, ticket }: Omit<Props, 'ticketKey'> & { ticket: Ticket }) {
  const [draft, setDraft] = useState<string | null>(null);
  const rename = useIntentMutation(generation, ticket.key);
  if (draft === null) return <><h3 className="min-w-0 flex-1 select-text text-xl leading-7 font-semibold tracking-tight text-foreground">{ticket.title}</h3>
    {!(ticket.type === 'story' && ticket.status !== 'backlog') && canPlanTicket(ticket.type) && <Button type="button" variant="ghost" size="icon-sm" aria-label="编辑标题" className="text-muted-foreground" onClick={() => setDraft(ticket.title)}><Pencil /></Button>}</>;
  const title = draft.trim();
  return <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={event => {
    event.preventDefault();
    if (!title || title === ticket.title || rename.isPending) return;
    rename.mutate(() => api.ticket.update({ key: ticket.key, title }), { onSuccess: () => setDraft(null) });
  }}><input autoFocus aria-label="单据标题" value={draft} disabled={rename.isPending} onChange={event => setDraft(event.target.value)} className="h-9 min-w-0 flex-1 rounded-md border border-border bg-surface-canvas px-2 text-base" />
    <Button type="submit" size="sm" disabled={!title || title === ticket.title || rename.isPending}>保存</Button><Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>取消</Button></form>;
}

function TicketHumanInput({ api, generation, ticketKey, words, offline, locked }: Props & { words: string; offline: boolean; locked: boolean }) {
  const [draft, setDraft] = useState<string | null>(null);
  const update = useIntentMutation(generation, ticketKey);
  const canSave = !offline && !update.isPending && !!draft?.trim() && draft !== words;
  return <section aria-label="原话" className="group/original mt-4 rounded-xl border border-border/70 bg-surface-container-low/60 px-4 py-3">
    <div className="mb-2 flex items-center justify-between">
      <h4 className="inline-flex items-center gap-1.5 text-xs font-medium text-muted-foreground"><User className="size-3.5" aria-hidden="true" />原话</h4>
      {draft === null && !offline && !locked && <Button type="button" variant="ghost" size="sm" aria-label="编辑原话"
        className="text-muted-foreground opacity-60 transition-opacity group-hover/original:opacity-100 group-focus-within/original:opacity-100 pointer-coarse:min-h-11 pointer-coarse:opacity-100"
        onClick={() => setDraft(words)}><Pencil className="size-3.5" aria-hidden="true" /><span>编辑原话</span></Button>}
    </div>
    {draft === null ? <p className="select-text whitespace-pre-wrap text-[15px] leading-7 text-foreground">{words}</p> :
      <form className="space-y-2" onSubmit={event => {
        event.preventDefault();
        if (!canSave) return;
        update.mutate(() => api.ticket.update({ key: ticketKey, human_input: draft }), { onSuccess: () => setDraft(null) });
      }}>
        <Textarea autoFocus aria-label="原话" rows={2} className="max-h-64 bg-surface-canvas" value={draft}
          disabled={update.isPending} onChange={event => setDraft(event.target.value)} />
        <div className="flex justify-end gap-2">
          <Button type="button" size="sm" variant="ghost" disabled={update.isPending} onClick={() => setDraft(null)}>取消</Button>
          <Button type="submit" size="sm" disabled={!canSave}>保存</Button>
        </div>
      </form>}
  </section>;
}

function WorkbenchContent({ api, ticket, generation, target, children }: Omit<Props, 'ticketKey'> & { ticket: Ticket }) {
  const { key, meta, story_key: storyKey } = ticket;
  const planning = canPlanTicket(ticket.type);
  const ticketQueryKey = ['workspace', generation, 'ticket', key];
  const listKey = [...ticketQueryKey, 'sessions'];
  const chatKey = [...ticketQueryKey, 'chat'];
  const cache = useQueryClient();
  const compact = useShellLayout() === 'compact';
  const [view] = useState(() => ticketViewState(target));
  const [current, select] = useState(view.tab);
  function setCurrent(tab: DetailTab) {
    view.tab = tab;
    select(tab);
    setReveal(undefined);
  }
  const [reveal, setReveal] = useState<CiReveal>();
  const [sessionReveal, setSessionReveal] = useState<SessionReveal>();
  const [highlighted, setHighlighted] = useState<string>();
  const opened = useRef(0);
  const article = useRef<HTMLElement>(null);
  const [expanded, setExpanded] = useState(() => typeof window === 'undefined');
  const wide = expanded && !compact;
  const offline = useOfflineOwner(ticket);
  useTicketThumbnailPrefetch(ticket, !!offline);
  useLayoutEffect(() => {
    const element = article.current;
    if (!element) return;
    function resize(width: number) {
      if (width > 0) setExpanded(previous => width >= (previous ? 864 : 880));
    }
    resize(element.clientWidth);
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(entries => resize(entries[0]?.contentRect.width ?? element.clientWidth));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // A Story or Epic with sessions follows its planner session like an execution ticket: tool calls, elapsed time and status.
  const live = !storyKey && !offline && (!planning || !!ticket.sessions?.length);
  // Only an execution ticket talks with the ticket Bot. A Story or Epic shows the comments on its record, where the planner files its sync summary.
  const chatLive = live && !planning;
  const activeSession = (refs: WorkspaceResult<'ticket.session.list'> | undefined) => refs?.some(ref => ref.status === 'running' || ref.status === 'queued') ?? false;
  const list = useQuery({ queryKey: listKey, queryFn: () => api.ticket.session.list({ key }), enabled: live,
    refetchInterval: query => ticket.live_stage || ticket.status === 'in_progress' || activeSession(query.state.data ?? ticket.sessions) ? 2000 : false });
  const chat = useQuery({ queryKey: chatKey, queryFn: () => api.ticket.chat.list({ key, limit: 50 }), enabled: chatLive,
    refetchInterval: query => {
      const activeRuns = query.state.data?.activeRuns.some(run => run.status !== 'failed') ?? false;
      if (offline || (!ticket.live_stage && ticket.status !== 'in_progress' && !activeRuns && !activeSession(list.data ?? ticket.sessions))) return false;
      return activeRuns ? 1000 : 2000;
    } });
  const [olderMessages, setOlderMessages] = useState<ThreadMessage[]>([]);
  const [olderHasMore, setOlderHasMore] = useState<boolean>();
  const [olderPending, setOlderPending] = useState(false);
  const [olderError, setOlderError] = useState(false);
  const messages = planning ? recordedComments(ticket)
    : chat.data ? (olderMessages.length ? mergeThreadMessages(olderMessages, chat.data.messages) : chat.data.messages)
    : (offline || isNodeOffline(chat.error) ? recordedThread(ticket) : []);
  const discussionTotalCount = chat.data?.totalCount ?? messages.length;
  const discussionHasMore = !planning && (olderHasMore ?? chat.data?.hasMore ?? false) && messages.length < discussionTotalCount;
  async function loadOlder() {
    const before = messages[0]?.id;
    if (!before || olderPending || !discussionHasMore) return;
    setOlderPending(true);
    setOlderError(false);
    try {
      const page = await api.ticket.chat.list({ key, limit: 50, before });
      setOlderMessages(previous => mergeThreadMessages(page.messages, previous));
      setOlderHasMore(page.hasMore);
    } catch {
      setOlderError(true);
    } finally {
      setOlderPending(false);
    }
  }
  const sessions = storyKey ? [] : list.data ?? ticket.sessions ?? [];
  const activity = offline ? undefined : chat.data?.activeRuns[0];
  const stage = offline ? undefined : ticket.live_stage;
  // A planner can be working before the first recorded comment.
  const showDiscussion = !storyKey && (!planning || messages.length > 0 || (stage && stage.kind !== 'ticket_bot'));
  const pendingProposal = ticket.proposals?.find(proposal => proposal.status === 'pending');
  const manualReview = !storyKey && !planning && ticket.status === 'in_review' && !meta?.todo_id && !ticket.spec_summary.pending && !ticket.spec_summary.failed;
  const showDecision = !!pendingProposal || (!meta?.pending_instruction && !meta?.review_required && (needsReview(ticket) || hasInboxDecision(ticket) || manualReview));
  const refresh = () => Promise.all([
    cache.invalidateQueries({ queryKey: ticketQueryKey, exact: true }), cache.invalidateQueries({ queryKey: ['workspace', generation, 'tickets'] }),
    cache.invalidateQueries({ queryKey: workspaceChannelsKey(generation) }), cache.invalidateQueries({ queryKey: chatKey, exact: true }),
    cache.invalidateQueries({ queryKey: listKey, exact: true }), cache.invalidateQueries({ queryKey: [...ticketQueryKey, 'file'] }),
  ]);
  const canRetry = !planning && meta?.todo_id && meta.worktree_id && !meta.pending_cleanup &&
    (ticket.status === 'in_review' || (meta.last_failure && ['blocked', 'in_progress'].includes(ticket.status))) &&
    (meta.candidate_commit || meta.last_failure) && (!meta.pending_instruction || (meta.last_failure && meta.pending_instruction.kind === 'approve'));
  const retryDelivery = useMutation({ mutationFn: () => api.ticket.retryDelivery({ key }), retry: false, onSettled: refresh });
  const act = async (params: ChannelCardActionParams) => { await api.channel.card.action(params); await refresh(); };
  useLayoutEffect(() => {
    if (offline || !sessionReveal || opened.current === sessionReveal.nonce || (!wide && current !== 'sessions')) return;
    const row = Array.from(article.current?.querySelectorAll<HTMLElement>('[data-session-id]') ?? []).find(row => row.dataset.sessionId === sessionReveal.sessionId);
    if (!row && list.isFetching) return;
    opened.current = sessionReveal.nonce;
    const section = row?.closest('details');
    if (section) section.open = true;
    row?.scrollIntoView?.({ block: 'nearest', behavior: 'instant' });
    setHighlighted(sessionReveal.sessionId);
    pushSidePanel({ view: 'transcript', ticketKey: key, sessionId: sessionReveal.sessionId, generation });
  }, [sessionReveal, sessions, list.isFetching, generation, key, wide, current, offline]);
  useEffect(() => { if (!highlighted) return; const timeout = setTimeout(() => setHighlighted(undefined), 1800); return () => clearTimeout(timeout); }, [highlighted]);
  const hasComposer = showDiscussion && !planning;
  const syncKeys = [...new Set(messages.flatMap(message => [...message.created_tasks ?? [], ...message.covered_tasks ?? []]))];
  const syncTasks = useTicketSummaries(api.ticket, generation, { keys: syncKeys }, syncKeys.length > 0);
  const discussion = showDiscussion && <TicketThread ticket={ticket} runtime={api.ticket.runtime} messages={messages} syncTasks={syncTasks.data} attachments={ticket.attachments} generation={generation}
    activity={activity} pending={chatLive && chat.isPending} error={chatLive && chat.isError ? requestFailure(chat.error, '读取讨论串失败：') : undefined} offline={offline}
    hasMore={!planning && discussionHasMore} totalCount={discussionTotalCount} olderPending={olderPending} olderError={olderError} onLoadOlder={loadOlder}
    onRevealCi={target => { if (!wide) setCurrent('verification'); setReveal({ ...target }); }}
    onRevealSession={sessionId => {
      if (!sessions.some(session => session.sessionId === sessionId)) void list.refetch();
      if (!wide) setCurrent('sessions');
      setSessionReveal(previous => ({ sessionId, nonce: (previous?.nonce ?? 0) + 1 }));
    }} onCardAction={act} />;
  const composer = hasComposer &&
    <TicketThreadComposer activity={activity} botStage={stage?.kind === 'ticket_bot'} disabled={!!offline}
      initialDraft={view.draft} onDraft={draft => { view.draft = draft; }} send={async (message, files) => {
      const uploads = await uploadTicketFiles(api.ticket, files);
      try {
        if (ticket.project) await api.ticket.comment({ key, body: message, ...(uploads && { uploads }) });
        else await api.ticket.instruct({ key, kind: 'follow_up', text: message, ...(uploads && { uploads }) });
      } finally { await refresh(); }
    }} />;
  const parentLink = storyKey && <button type="button" className="min-h-11 text-primary hover:underline"
    onClick={() => pushSidePanel({ view: 'ticket', ticketKey: storyKey, generation })}>打开执行父单 {storyKey}</button>;
  const tabs = !planning && !wide;
  const showDiscussionPanel = !tabs || current === 'discussion';
  const columns = cn('mx-auto w-full max-w-[1236px]', wide ? 'grid grid-cols-[minmax(0,1fr)_312px] gap-x-10 px-8' : 'flex flex-col px-4');
  // Single page scroll: keep the composer sticky inside the left column so it never blocks the right inspector or creates a second scrollbar.
  const content =
    <div className={cn(columns, 'min-h-full pt-6')}>
      <div className={cn('flex min-w-0 flex-col', !wide && showDiscussionPanel && 'flex-1')}>
        <header className="flex flex-wrap items-start gap-2">
          <TicketTitle api={api} generation={generation} ticket={ticket} />
          {canRetry && <Button type="button" size="sm" variant="outline" disabled={!!offline || retryDelivery.isPending}
            title="保留候选提交，重验门禁并交付，不启动 Worker" onClick={() => retryDelivery.mutate()}>重试交付</Button>}
          {planning && ticket.status !== 'cancelled' &&
            <CreateTicketShortcut api={api} generation={generation} parent={ticket} project={ticket.project} />}
        </header>
        {retryDelivery.error && <p role="alert" className="text-sm text-destructive">{requestFailure(retryDelivery.error, '重试交付失败：')}</p>}
        <TicketSubtitle ticket={ticket} api={api} generation={generation} />
        {ticket.type === 'story' && ticket.status !== 'backlog' && <p role="status" className="mt-3 rounded-lg border border-border/70 bg-surface-container-low px-3 py-2 text-xs text-muted-foreground">
          进行中或已关闭的 Story 已锁定需求内容，仅未启动状态可编辑。如需变更，请新建 Story 并使用 supersedes 取代。
        </p>}
        {ticket.human_input && ticket.type !== 'epic' && <TicketHumanInput api={api} generation={generation} ticketKey={key} words={ticket.human_input} offline={!!offline}
          locked={ticket.type === 'story' && ticket.status !== 'backlog'} />}
        {offline && <div className="mt-4"><OfflineOwnerNotice owner={offline} /></div>}
        {showDecision && <div className="mt-4"><TicketReviewCard ticket={ticket} api={api} generation={generation} refresh={refresh} inWorkbench /></div>}
        {pendingProposal && <ProposalDetails key={pendingProposal.id} proposal={pendingProposal} />}
        <TicketDescriptionSection ticket={ticket} api={api} generation={generation} offline={offline} />
        {tabs && <TicketDetailTabs ticket={ticket} offline={!!offline} current={current} setCurrent={setCurrent} discussionCount={messages.length} sessionCount={sessions.length} />}
        {(!planning || showDiscussion) && <Activity mode={showDiscussionPanel ? 'visible' : 'hidden'}>
          <section aria-label={wide ? '讨论' : undefined} role={tabs ? 'tabpanel' : undefined} id={`ticket-${key}-discussion-panel`}
            aria-labelledby={tabs ? `ticket-${key}-discussion` : undefined} className={cn('flex min-w-0 flex-1 flex-col', wide ? 'mt-8' : 'pt-4')}>
            {wide && <h4 className="mb-3 text-[13px] font-medium">讨论 <span className="font-mono text-xs text-muted-foreground">{messages.length}</span></h4>}
            {parentLink || discussion}
          </section>
        </Activity>}
        {composer && <Activity mode={showDiscussionPanel ? 'visible' : 'hidden'}>
          <div className="sticky bottom-0 z-10 mt-auto bg-surface-canvas pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">{composer}</div>
        </Activity>}
      </div>
      {(!tabs || current !== 'discussion') && <div role={wide ? 'complementary' : tabs ? 'tabpanel' : undefined}
        aria-label={wide ? '单据分区' : undefined} id={tabs ? `ticket-${key}-${current}-panel` : undefined}
        aria-labelledby={tabs ? `ticket-${key}-${current}` : undefined}
        className={cn('min-w-0 pb-6 empty:hidden', !wide && (planning ? 'mt-7' : 'pt-4'),
          tabs && 'space-y-[18px]')}>
        {tabs && current === 'sessions' && parentLink || <TicketInspector ticket={ticket} api={api} generation={generation} reveal={reveal} view={view}
          tab={tabs ? current : undefined} sessions={sessions} sessionsPending={live && list.isPending}
          sessionsError={live && list.isError ? requestFailure(list.error, '读取会话列表失败：') : undefined}
          highlighted={highlighted} offline={offline} showDecision={showDecision} />}
      </div>}
    </div>;
  return <article ref={article} data-ticket-canvas="" className={cn('@container/ticket flex h-full min-h-0 w-full min-w-0 flex-col wrap-anywhere text-sm', compact && '[&_button]:min-h-11 [&_button]:min-w-11 [&_label]:min-h-11 [&_summary]:min-h-11 [&_a]:min-h-11')}>
    <div className="min-h-0 flex-1 overflow-y-auto overscroll-none">
      {children}
      {content}
    </div>
  </article>;
}
