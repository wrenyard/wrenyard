import type { ReactNode } from 'react';
import { cn } from 'cn';
import { useMutation } from '@tanstack/react-query';
import { isRequestedTicketReview, type ChannelDecision } from '@wrenyard/protocol/channel';
import { isReviewMedia } from '@wrenyard/protocol/common';
import type { TicketArtifact } from '../../../ticket-evidence';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { TicketTypeIcon } from '../../components/TicketTypeIcon';
import { cardSurfaces } from '../../lib/card-surfaces';
import { DEVICE_OFFLINE_NOTICE, requestFailure, type OfflineOwner } from '../../lib/offline-owner';
import { useOfflineOwner } from '../../lib/queries';
import { openSidePanel } from '../../lib/side-panel';
import type { BoardTicket } from '../board/model';
import { evidenceCardItems, evidenceIdentity, EvidenceGallery, EvidencePreview, galleryItem, useTicketArtifacts } from './EvidenceGallery';
import { BotReply } from './BotReply';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';
import { ProposalReview } from './ProposalReview';
import { TicketDecisionCard } from './TicketDecisionCard';

type ReviewTicket = Omit<BoardTicket, 'comment_count'>;
type Props = { api: WorkspaceBridge; generation: number; refresh: () => Promise<unknown> };

function ReviewCard({ title, description, media, choices, refresh, reply, details, offline, notice, surface = 'card' }: {
  title: ReactNode; description?: string; media: ReactNode;
  choices: { id: string; label: string; run: () => Promise<unknown> }[]; refresh: Props['refresh'];
  reply?: (text: string) => Promise<unknown>; details?: ReactNode; surface?: keyof typeof cardSurfaces;
  /** The offline device of the ticket: every choice and reply waits for it. */
  offline?: OfflineOwner;
  /** Whether the card names that device itself; a workbench states it once above its cards. */
  notice?: boolean;
}) {
  const action = useMutation({ mutationFn: async (run: () => Promise<unknown>) => { await run(); }, onSettled: refresh, retry: false });
  return <article aria-label="决策请求" data-surface={surface} className={cn('min-w-0 space-y-3 p-4 text-sm', cardSurfaces[surface])}>
    {offline && notice && <OfflineOwnerNotice owner={offline} />}
    <h3 className="font-semibold wrap-anywhere">{title}</h3>
    {description && <p className="select-text whitespace-pre-wrap wrap-anywhere">{description}</p>}
    {media}
    {choices.length > 0 && <div className="flex flex-wrap gap-2">{choices.map(choice => <button type="button" key={choice.id} disabled={action.isPending || !!offline}
      title={offline ? DEVICE_OFFLINE_NOTICE : undefined}
      className="min-w-0 rounded-lg bg-surface-container px-3 py-2 font-medium wrap-anywhere hover:bg-surface-container-high disabled:opacity-60" onClick={() => action.mutate(choice.run)}>{choice.label}</button>)}</div>}
    {action.isPending && <p role="status" className="text-xs text-muted-foreground">正在发送指令…</p>}
    {action.error && <p role="alert" data-surface="inset" className="rounded-lg bg-surface-container-low px-3 py-1.5 wrap-anywhere text-destructive">{requestFailure(action.error, '操作失败：')}</p>}
    {reply && <BotReply singleLine send={reply} refresh={refresh} offline={offline} />}
    {details}
  </article>;
}

function decisionChoices(api: WorkspaceBridge, decision: NonNullable<BoardTicket['decisionCard']>) {
  const { channelId, messageId, cardIndex, card } = decision;
  return card.options.map(({ id, label }) => ({ id, label,
    run: () => api.channel.card.action({ channelId, messageId, cardIndex, action: 'resolve_decision', optionId: id }),
  }));
}

type TicketReviewProps = Props & { ticket: ReviewTicket; inWorkbench?: boolean };

function reviewProposal(ticket: ReviewTicket, inWorkbench?: boolean) {
  const action = ticket.decisionCard?.card.options.find(option => option.action?.type === 'ticket.proposal.resolve')?.action;
  const proposal = action?.type === 'ticket.proposal.resolve' ? ticket.proposals?.find(p => p.id === action.proposalId)
    : inWorkbench ? ticket.proposals?.find(p => p.status === 'pending') : undefined;
  return { action, proposal };
}

export function ticketReviewMedia(ticket: ReviewTicket, artifacts: TicketArtifact[], inWorkbench?: boolean) {
  const { action, proposal } = reviewProposal(ticket, inWorkbench);
  if (action || proposal) return [];
  const attached = ticket.decisionCard?.evidence?.flatMap(card => evidenceCardItems(card, artifacts, true)) ?? [];
  const media = attached.length ? attached : artifacts.filter(item => isReviewMedia(item.uri)).map(item => galleryItem(ticket.key, item));
  const seen = new Set<string | undefined>();
  return media.filter(item => {
    const identity = evidenceIdentity(item);
    if (seen.has(identity)) return false;
    seen.add(identity);
    return true;
  });
}

export function TicketReviewCard(props: TicketReviewProps) {
  const { ticket, generation, api, refresh, inWorkbench } = props;
  // The review is taken by the device of the ticket; while it is offline the card only states the case.
  const offline = useOfflineOwner(ticket);
  const surface = inWorkbench ? 'inset' : 'card';
  const decision = ticket.decisionCard;
  const { action, proposal } = reviewProposal(ticket, inWorkbench);
  if (proposal) {
    const card = <ProposalReview key={proposal.id} proposal={proposal} generation={generation} ticket={ticket} refresh={refresh} surface={surface}
      offline={offline}
      sendReply={text => api.ticket.botReply({ key: ticket.key, text })} resolve={choice => {
        if (!decision || action?.type !== 'ticket.proposal.resolve') return api.ticket.proposal.resolve({ key: ticket.key, proposalId: proposal.id, decision: choice });
        const option = decision.card.options.find(o => o.action?.type === 'ticket.proposal.resolve' && o.action.proposalId === proposal.id && o.action.decision === choice);
        if (!option) throw new Error('提案选项不可用');
        return api.channel.card.action({ channelId: decision.channelId, messageId: decision.messageId, cardIndex: decision.cardIndex, action: 'resolve_decision', optionId: option.id });
      }} />;
    return inWorkbench ? <section aria-label="待处理">{card}</section> : card;
  }
  if (action) return <p role="status" data-surface={surface} className={cn('p-4 text-sm text-muted-foreground', cardSurfaces[surface])}>提案详情暂不可用</p>;
  return <DeliveryReviewCard {...props} offline={offline} />;
}

function DeliveryReviewCard({ ticket, api, generation, refresh, inWorkbench, offline }: TicketReviewProps & { offline?: OfflineOwner }) {
  // The held evidence is the device's own record and is not asked for while the device is offline.
  const { artifacts } = useTicketArtifacts(id => api.ticket.runtime.get({ id }), generation, ticket, !offline);
  const { key, decisionCard, meta } = ticket;
  const media = ticketReviewMedia(ticket, artifacts, inWorkbench);
  const ticketReview = ticket.type !== 'story' && ticket.status === 'in_review' && (!decisionCard || isRequestedTicketReview(ticket) ||
    decisionCard.card.options.some(option => option.action?.type === 'ticket.transition'));
  if (ticketReview) return <TicketDecisionCard ticket={ticket} api={api} generation={generation} refresh={refresh}
    inWorkbench={inWorkbench} media={media} offline={offline} />;
  const title = decisionCard?.card.prompt || `${key} · ${ticket.title}`;
  const description = decisionCard?.card.summary || decisionCard?.text || meta?.escalation?.summary || ticket.blocked_reason;
  return <ReviewCard surface={inWorkbench ? 'inset' : 'card'} title={inWorkbench ? title : <button type="button"
    className="inline-flex max-w-full items-baseline gap-2 text-left hover:underline"
    onClick={() => openSidePanel({ view: 'ticket', ticketKey: key, generation })}><TicketTypeIcon type={ticket.type} /><span className="min-w-0">{title}</span></button>}
    description={description ?? undefined} media={media.length > 0 && <EvidenceGallery items={media} strip inset />}
    choices={decisionCard ? decisionChoices(api, decisionCard) : []} refresh={refresh} offline={offline} notice={!inWorkbench}
    reply={decisionCard && ticket.project ? text => api.ticket.botReply({ key, text }) : undefined} />;
}

export function ChannelReviewCard({ decision, api, generation, refresh, available, channelHref }: Props & {
  decision: ChannelDecision; available: boolean; channelHref: string;
}) {
  const { evidence, card, channelId, threadRootId, messageId } = decision;
  return <ReviewCard title={card.prompt} description={card.summary}
    media={evidence.map((item, i) => <EvidencePreview key={i} api={api} generation={generation} card={item} strip />)}
    choices={available ? decisionChoices(api, decision) : []} refresh={refresh}
    reply={available ? text => api.channel.thread.reply({ channelId, threadRootId: threadRootId || messageId, authorKind: 'user', authorId: 'user', text }) : undefined}
    details={<>
      {!available && <p role="status" className="text-xs text-muted-foreground">此决策当前不可操作</p>}
      <a href={channelHref} className="inline-flex min-h-11 items-center text-xs text-primary hover:underline">在频道中查看</a>
    </>} />;
}
