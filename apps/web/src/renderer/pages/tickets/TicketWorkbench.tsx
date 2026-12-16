import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { ChannelCardActionParams } from '@wrenyard/protocol/channel';
import { Activity, Fragment, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { copyToClipboard } from '../channels/shell-actions';
import { Pencil } from 'lucide-react';
import { canPlanTicket } from '@wrenyard/protocol/common';
import { cn } from 'cn';
import { uploadTicketFiles } from './TicketFilePicker';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { backSidePanel, pushSidePanel } from '../../lib/side-panel';
import { IntentLock, useIntentMutation } from './IntentLock';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';
import { TicketReviewCard } from './TicketReviewCard';
import { ProposalDetails } from './ProposalReview';
import { hasInboxDecision, needsReview } from '../board/model';
import { TicketSubtitle } from './TicketSubtitle';
import { TicketDetailTabs, TicketDescriptionSection, TicketInspector, type SessionReveal } from './TicketDetailTabs';
import { TicketThread, type CiReveal } from './TicketThread';
import { TicketThreadComposer } from './TicketThreadComposer';
import { recordedComments, recordedThread } from './recorded-thread';
import { useOfflineOwner, usePendingTicketPatch } from '../../lib/queries';
import { isNodeOffline, requestFailure } from '../../lib/offline-owner';
import { workspaceChannelsKey } from '../../lib/channel-read';
import { useShellLayout } from '../../lib/layout';
import { isMissingTicket, ticketDetailQuery } from '../../lib/ticket-queries';
import { ticketViewState, type DetailTab } from './workbench-state';

type Ticket = WorkspaceResult<'ticket.get'>;
type Props = { api: WorkspaceBridge; generation: number; ticketKey: string; target?: object; children?: ReactNode };

export function TicketBreadcrumb({ api, generation, ticketKey }: Props) {
  const { data: ticket } = useQuery(ticketDetailQuery(api.ticket, generation, ticketKey));
  if (!ticket) return <span className="font-mono text-xs">{ticketKey}</span>;
  const parent = ticket.parent ?? ticket.story_key;
  const ancestors = ticket.ancestors ?? (parent ? [parent] : []);
  return <nav aria-label="单据路径" className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground">
    {(ticket.project || ancestors.length > 0) && <div className="flex min-w-0 items-center gap-1.5 overflow-hidden">
      {ticket.project && <><span className="truncate" title={ticket.project}>{ticket.project}</span><span>/</span></>}
      {ancestors.map(key => <Fragment key={key}>
        <button type="button" data-property="parent" title={`打开父单 ${key}`} className="truncate font-mono hover:text-primary pointer-coarse:min-h-11"
          onClick={() => pushSidePanel({ view: 'ticket', ticketKey: key, generation })}>{key}</button><span>/</span>
      </Fragment>)}
    </div>}
    <button type="button" aria-label="复制单号" title="复制单号" className="shrink-0 font-mono text-foreground hover:text-primary pointer-coarse:min-h-11"
      onClick={() => void copyToClipboard(ticket.key, '已复制单号').catch(() => undefined)}>{ticket.key}</button>
  </nav>;
}

export function TicketWorkbench({ api, generation, ticketKey, target, children }: Props) {
  const pendingPatch = usePendingTicketPatch();
  const detail = useQuery(ticketDetailQuery(api.ticket, generation, ticketKey));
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
    {canPlanTicket(ticket.type) && <Button type="button" variant="ghost" size="icon-sm" aria-label="编辑标题" className="text-muted-foreground" onClick={() => setDraft(ticket.title)}><Pencil /></Button>}</>;
  const title = draft.trim();
  return <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={event => {
    event.preventDefault();
    if (!title || title === ticket.title || rename.isPending) return;
    rename.mutate(() => api.ticket.update({ key: ticket.key, title }), { onSuccess: () => setDraft(null) });
  }}><input autoFocus aria-label="单据标题" value={draft} disabled={rename.isPending} onChange={event => setDraft(event.target.value)} className="h-9 min-w-0 flex-1 rounded-md border border-border bg-surface-canvas px-2 text-base" />
    <Button type="submit" size="sm" disabled={!title || title === ticket.title || rename.isPending}>保存</Button><Button type="button" size="sm" variant="ghost" onClick={() => setDraft(null)}>取消</Button></form>;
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
  const list = useQuery({ queryKey: listKey, queryFn: () => api.ticket.session.list({ key }), enabled: live, refetchInterval: 2000 });
  const chat = useQuery({ queryKey: chatKey, queryFn: () => api.ticket.chat.list({ key }), enabled: chatLive,
    refetchInterval: offline ? false : query => query.state.data?.activeRuns.some(run => run.status !== 'failed') ? 1000 : 2000 });
  const sessions = storyKey ? [] : list.data ?? ticket.sessions ?? [];
  const messages = planning ? recordedComments(ticket) : chat.data?.messages ?? (offline || isNodeOffline(chat.error) ? recordedThread(ticket) : []);
  // The discussion of a Story or Epic appears once a comment is on its record.
  const showDiscussion = !storyKey && (!planning || messages.length > 0);
  const pendingProposal = ticket.proposals?.find(proposal => proposal.status === 'pending');
  const manualReview = !storyKey && !planning && ticket.status === 'in_review' && !meta?.todo_id && !ticket.spec_summary.pending && !ticket.spec_summary.failed;
  const showDecision = !!pendingProposal || (!meta?.pending_instruction && !meta?.review_required && (needsReview(ticket) || hasInboxDecision(ticket) || manualReview));
  const refresh = () => Promise.all([
    cache.invalidateQueries({ queryKey: ticketQueryKey, exact: true }), cache.invalidateQueries({ queryKey: ['workspace', generation, 'tickets'] }),
    cache.invalidateQueries({ queryKey: workspaceChannelsKey(generation) }), cache.invalidateQueries({ queryKey: chatKey, exact: true }),
    cache.invalidateQueries({ queryKey: listKey, exact: true }), cache.invalidateQueries({ queryKey: [...ticketQueryKey, 'file'] }),
  ]);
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
  const discussion = showDiscussion && <TicketThread ticket={ticket} runtime={api.ticket.runtime} messages={messages} attachments={ticket.attachments} generation={generation}
    activity={offline ? undefined : chat.data?.activeRuns[0]} pending={chatLive && chat.isPending} error={chatLive && chat.isError ? requestFailure(chat.error, '读取讨论串失败：') : undefined} offline={offline}
    onRevealCi={target => { if (!wide) setCurrent('verification'); setReveal({ ...target }); }}
    onRevealSession={sessionId => {
      if (!sessions.some(session => session.sessionId === sessionId)) void list.refetch();
      if (!wide) setCurrent('sessions');
      setSessionReveal(previous => ({ sessionId, nonce: (previous?.nonce ?? 0) + 1 }));
    }} onCardAction={act} />;
  const composer = showDiscussion && !planning &&
    <TicketThreadComposer initialDraft={view.draft} onDraft={draft => { view.draft = draft; }} disabled={!!offline} send={async (message, files) => {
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
  const columns = cn('mx-auto w-full max-w-[1236px]', wide ? 'grid grid-cols-[minmax(0,1fr)_312px] gap-x-10 px-8' : 'px-4');
  const content =
    <div className={cn(columns, 'pt-6')}>
      <div className="flex min-w-0 flex-col">
        <header className="flex items-start gap-2"><TicketTitle api={api} generation={generation} ticket={ticket} /><IntentLock api={api.ticket} generation={generation} node={ticket} /></header>
        <TicketSubtitle ticket={ticket} api={api} generation={generation} />
        {offline && <div className="mt-4"><OfflineOwnerNotice owner={offline} /></div>}
        {showDecision && <div className="mt-4"><TicketReviewCard ticket={ticket} api={api} generation={generation} refresh={refresh} inWorkbench /></div>}
        {pendingProposal && <ProposalDetails key={pendingProposal.id} proposal={pendingProposal} />}
        <TicketDescriptionSection ticket={ticket} />
        {tabs && <TicketDetailTabs ticket={ticket} current={current} setCurrent={setCurrent} discussionCount={messages.length} sessionCount={sessions.length} />}
        {(!planning || showDiscussion) && <Activity mode={showDiscussionPanel ? 'visible' : 'hidden'}>
          <section aria-label={wide ? '讨论' : undefined} role={tabs ? 'tabpanel' : undefined} id={`ticket-${key}-discussion-panel`}
            aria-labelledby={tabs ? `ticket-${key}-discussion` : undefined} className={cn('flex min-w-0 flex-1 flex-col', wide ? 'mt-8' : 'pt-4')}>
            {wide && <h4 className="mb-3 text-[13px] font-medium">讨论 <span className="font-mono text-xs text-muted-foreground">{messages.length}</span></h4>}
            {parentLink || discussion}
          </section>
        </Activity>}
      </div>
      {(!tabs || current !== 'discussion') && <div role={wide ? 'complementary' : tabs ? 'tabpanel' : undefined}
        aria-label={wide ? '单据分区' : undefined} id={tabs ? `ticket-${key}-${current}-panel` : undefined}
        aria-labelledby={tabs ? `ticket-${key}-${current}` : undefined}
        className={cn('min-w-0 space-y-[18px] pb-6 empty:hidden', !wide && (planning ? 'mt-7' : 'pt-4'))}>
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
    {composer && <Activity mode={showDiscussionPanel ? 'visible' : 'hidden'}>
      <div className={cn(columns, 'shrink-0 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]')}>{composer}</div>
    </Activity>}
  </article>;
}
