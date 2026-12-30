import { DECISION_REPLY_MAX_LENGTH } from '@wrenyard/protocol/channel';
import { currentTicketStatus, TICKET_STATUS_LABELS, ticketElapsedLabel } from '@wrenyard/protocol/common';
import type { ChannelCardActionParams, DecisionCardPayload, DiffCardPayload, EvidenceCardPayload, LiveRunCardPayload, RichCardPayload, TicketCardPayload } from '@wrenyard/protocol/channel';
import { useState, type ReactNode } from 'react';
import { useShellLayout } from '../../lib/layout';
import { Activity, ChevronRight, FileText, GitCompareArrows, Images, LoaderCircle, type LucideIcon } from 'lucide-react';
import { cn } from 'cn';
import { cardSurfaces } from '../../lib/card-surfaces';
import { statusTone } from '../board/status';
import { StatusLabel, type StatusTone } from '../../components/status-label';
import { ClientIcon } from '../../components/ClientIcon';
import { TicketTypeIcon } from '../../components/TicketTypeIcon';
import type { ChannelPanelTarget } from '../../lib/side-panel';
import type { BoardTicket } from '../board/model';
import { compactModelLabel, useFormattedModelParts } from '../../lib/model-display';
import { actorRoleLabel } from '../../lib/role-labels';
import { DEVICE_OFFLINE_NOTICE, requestFailure } from '../../lib/offline-owner';

/** What a conversation knows about a ticket on the local board: a summary row, or the fuller board entry. */
export type ChannelTicket = Pick<BoardTicket, 'status' | 'type' | 'title'> & Partial<Pick<BoardTicket, 'meta' | 'project' | 'spec_summary'>>;

type CardAddress = Pick<ChannelCardActionParams, 'channelId' | 'messageId' | 'cardIndex'>;
interface ActionButton { label: string; action: ChannelCardActionParams & { action: 'resolve_decision' } }

/** Legacy diff card persisted before `diff-tbd` was promoted to `diff`. */
export type LegacyDiffTbdCardPayload = Omit<DiffCardPayload, 'kind'> & { readonly kind: 'diff-tbd' };
export type RenderableRichCardPayload = RichCardPayload | LegacyDiffTbdCardPayload;

/** Normalizes historical `diff-tbd` cards to the canonical `diff` card payload. */
export function normalizeRichCard(card: RenderableRichCardPayload): RichCardPayload {
  return card.kind === 'diff-tbd' ? { ...card, kind: 'diff' } : card;
}

export function cardTarget(card: RenderableRichCardPayload, text?: string): ChannelPanelTarget {
  const normalized = normalizeRichCard(card);
  if (normalized.kind === 'evidence') return { view: 'evidence', card: normalized };
  if (normalized.kind === 'diff') return { view: 'ticket-diff', ticketKey: normalized.ticketKey, card: normalized };
  return { view: 'ticket', card: normalized, ...(text && { text }) };
}

/** Where a ticket named in message prose opens: the same ticket view its card opens. */
export function ticketTarget(ticketKey: string, ticket: ChannelTicket): ChannelPanelTarget {
  return { view: 'ticket', card: { kind: 'ticket', ticketKey, ticketType: ticket.type, title: ticket.title, status: ticket.status,
    project: ticket.project ?? null, specSummary: { passed: ticket.spec_summary?.passed ?? 0, total: ticket.spec_summary?.total ?? 0 } } };
}

export function cardActions(card: RenderableRichCardPayload, address: CardAddress): ActionButton[] {
  const normalized = normalizeRichCard(card);
  if (normalized.kind !== 'decision' || normalized.resolvedOptionId !== undefined) return [];
  return normalized.options.map(option => ({ label: option.label, action: { ...address, action: 'resolve_decision', optionId: option.id } }));
}

const labels = { ticket: '单据', evidence: '交付证据', 'live-run': '运行记录', decision: '决策', diff: 'Diff' };
const statuses: Record<string, string> = { ...TICKET_STATUS_LABELS, running: '运行中', completed: '已完成', failed: '失败' };
export function statusLabel(status: string) { return statuses[status] ?? status; }

type DetailCardPayload = Exclude<RichCardPayload, DecisionCardPayload>;
const tiles: Record<DetailCardPayload['kind'], { icon: LucideIcon; tone: string }> = {
  ticket: { icon: FileText, tone: 'bg-primary/10 text-primary' },
  evidence: { icon: Images, tone: 'bg-surface-container text-muted-foreground' },
  'live-run': { icon: Activity, tone: 'bg-secondary-container text-on-secondary-container' },
  diff: { icon: GitCompareArrows, tone: 'bg-surface-container-high text-muted-foreground' },
};

function CardBody({ card, title, detail, summary, status }: { card: RichCardPayload; title: string; detail?: ReactNode; summary?: string; status?: { label: string; tone: StatusTone } }) {
  return <>
    <span className="flex min-w-0 items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
      {card.kind === 'ticket' && card.ticketType && <TicketTypeIcon type={card.ticketType} />}
      <span className="truncate">{labels[card.kind]} {card.ticketKey && <span className="font-mono text-foreground/70">{card.ticketKey}</span>}</span>
      {status && <StatusLabel className="ml-auto shrink-0 pl-2" {...status} />}
    </span>
    <strong className="mt-0.5 block break-words text-sm leading-snug font-semibold text-foreground">{title}</strong>
    {detail && <span className="mt-0.5 block truncate text-xs text-muted-foreground">{detail}</span>}
    {summary && <span className="mt-1 block break-words text-xs leading-relaxed text-muted-foreground">{summary}</span>}
  </>;
}

function TicketCard({ card, status }: { card: TicketCardPayload; status?: string }) {
  const current = currentTicketStatus(status ?? card.status);
  return <CardBody card={card} title={card.title} summary={card.summary} status={{ label: statusLabel(current), tone: statusTone(current) }}
    detail={card.escalation?.summary || <>{card.project ?? '无项目'} · 测试 <span className="font-mono tabular-nums">{card.specSummary.passed}/{card.specSummary.total}</span></>} />;
}
function EvidenceCard({ card }: { card: EvidenceCardPayload }) {
  return <CardBody card={card} title={card.summary} detail={`${card.artifacts.length} 个附件 · 点击查看画廊`} />;
}
function LiveRunCard({ card }: { card: LiveRunCardPayload }) {
  const tone = card.status === 'running' ? 'running' : card.status === 'failed' ? 'danger' : 'success';
  const modelParts = useFormattedModelParts(card.model);
  return <CardBody card={card} title={card.summary} status={{ label: statusLabel(card.status), tone }}
    detail={<>{actorRoleLabel(card.actor)}{modelParts && <> · <span title={modelParts.label}><ClientIcon client={modelParts.clientId} label={modelParts.clientIcon !== 'unknown' ? modelParts.client : undefined} size={13} className="mr-1 inline-block align-[-0.18em]" />{compactModelLabel(modelParts)}</span></>}{card.fallbackUsed && '（回退模型）'}
      {card.elapsedMs !== undefined && <> · <span className="font-mono tabular-nums">{ticketElapsedLabel(card.elapsedMs)}</span></>}</>} />;
}
function DecisionCard({ card }: { card: DecisionCardPayload }) {
  return <>
    <h3 className="text-sm leading-snug font-semibold wrap-anywhere text-foreground">{card.prompt}</h3>
    {card.summary && <p className="mt-1 text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere text-muted-foreground">{card.summary}</p>}
  </>;
}
function DiffCard({ card }: { card: DiffCardPayload }) {
  const detail = [
    `${card.commitCount} 次提交`,
    card.filesChanged !== undefined ? `${card.filesChanged} 个文件` : undefined,
    card.additions !== undefined || card.deletions !== undefined ? `+${card.additions ?? 0}/-${card.deletions ?? 0}` : undefined,
  ].filter(Boolean).join(' · ');
  return <CardBody card={card} title={card.summary} detail={detail} />;
}

export function CardSummary({ card, status }: { card: RenderableRichCardPayload; status?: string }) {
  const normalized = normalizeRichCard(card);
  switch (normalized.kind) {
    case 'ticket': return <TicketCard card={normalized} status={status} />;
    case 'evidence': return <EvidenceCard card={normalized} />;
    case 'live-run': return <LiveRunCard card={normalized} />;
    case 'decision': return <DecisionCard card={normalized} />;
    case 'diff': return <DiffCard card={normalized} />;
  }
}

export interface CardHandlers {
  onOpen: (target: ChannelPanelTarget) => void;
  onAction: (params: ChannelCardActionParams) => Promise<void>;
}

function useCardAction(onAction: CardHandlers['onAction']) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function act(action: ChannelCardActionParams) {
    setPending(true);
    setError('');
    try { await onAction(action); }
    catch (cause) { setError(requestFailure(cause, '操作失败：')); }
    finally { setPending(false); }
  }
  return { pending, error, act };
}

function DecisionInline({ card, address, text, evidence, disabled = false, onOpen, onAction }: CardHandlers & {
  card: DecisionCardPayload; address: CardAddress; text?: string; evidence?: ReactNode;
  /** Set while the device that would take the decision is offline; the card then only reads. */
  disabled?: boolean;
}) {
  const compact = useShellLayout() === 'compact';
  const { pending, error, act } = useCardAction(onAction);
  const [reply, setReply] = useState('');
  const resolved = card.resolvedOptionId;
  const selected = card.options.find(option => option.id === resolved)?.label;
  const locked = pending || disabled;
  const hint = disabled ? DEVICE_OFFLINE_NOTICE : undefined;
  return <div data-surface="card" data-card-kind="decision" className={cn('w-full min-w-0 max-w-md px-3 py-2.5', cardSurfaces.card)}>
    {resolved !== undefined ? <p role="status" className="text-sm font-medium wrap-anywhere text-foreground">
      {resolved === 'stale' && !selected ? '已由后续消息取代' : `已决定：${selected ?? resolved}`}
    </p> : <>
      <DecisionCard card={card} />
      {evidence}
      <input type="text" aria-label="补充回复（可选）" placeholder="补充回复（可选）" value={reply} disabled={locked} title={hint}
        className={cn('mt-2 w-full min-w-0 rounded-lg bg-surface-container px-2.5 py-1.5 focus:bg-surface-container-high disabled:opacity-60', compact ? 'text-base' : 'text-xs')}
        onChange={event => setReply(Array.from(event.currentTarget.value).slice(0, DECISION_REPLY_MAX_LENGTH).join(''))} />
      <div className={cn('mt-2 flex gap-1.5', compact ? 'flex-col items-stretch' : 'flex-wrap items-center')}>
        {cardActions(card, address).map(({ label, action }) => <button type="button" key={action.optionId} disabled={locked} title={hint}
          className={cn('rounded-lg bg-surface-container px-3 py-1 text-xs font-medium text-foreground enabled:hover:bg-surface-container-high disabled:text-muted-foreground', compact ? 'min-h-11' : 'min-h-7')}
          onClick={() => void act({ ...action, ...(reply.trim() && { reply: reply.trim() }) })}>{label}</button>)}
        {pending && <LoaderCircle aria-label="正在提交决策" className="size-3.5 animate-spin text-muted-foreground" />}
      </div>
    </>}
    {error && <p role="alert" data-surface="inset" className="mt-1.5 rounded-lg bg-surface-container-low px-2.5 py-1.5 text-xs text-destructive">{error}</p>}
    <a href={`#${encodeURIComponent(`decision:${card.decisionId}`)}`} className="mt-1.5 inline-block text-[11px] text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
      onClick={event => { event.preventDefault(); onOpen(cardTarget(card, text)); }}>查看详情</a>
  </div>;
}

type RichCardProps = CardHandlers & {
  card: RenderableRichCardPayload; status?: string; channelId: string; messageId: string; cardIndex: number; text?: string; evidence?: ReactNode;
  /** The ticket's latest acceptance evidence as a small thumbnail; absent when the ticket has none. */
  thumbnail?: ReactNode;
  /** Set while the device that would take a decision is offline; the decision can then only be read. */
  disabled?: boolean;
};

export function RichCard({ card, text, evidence, thumbnail, ...props }: RichCardProps) {
  const normalized = normalizeRichCard(card);
  if (normalized.kind === 'decision') {
    const { channelId, messageId, cardIndex, onOpen, onAction, disabled } = props;
    return <DecisionInline card={normalized} text={text} evidence={evidence} address={{ channelId, messageId, cardIndex }} onOpen={onOpen} onAction={onAction} disabled={disabled} />;
  }
  return <DetailCard card={normalized} {...props} thumbnail={thumbnail} />;
}

function DetailCard({ card, status, onOpen, thumbnail }: Pick<RichCardProps, 'status' | 'onOpen' | 'thumbnail'> & { card: DetailCardPayload }) {
  const compact = useShellLayout() === 'compact';
  const tile = tiles[card.kind];
  const Icon = tile.icon;
  return <div data-surface="card" data-card-kind={card.kind} className={cn(compact && 'w-full max-w-full', cardSurfaces.card, 'group/card overflow-hidden transition-colors hover:border-primary/30')}>
    <button type="button" className="flex w-full items-start gap-3 px-3 py-2.5 text-left" onClick={() => onOpen(cardTarget(card))}>
      <span aria-hidden="true" className={cn('mt-0.5 inline-flex size-8 shrink-0 items-center justify-center rounded-lg', tile.tone)}>
        <Icon className="size-3.5" />
      </span>
      <span className="min-w-0 flex-1"><CardSummary card={card} status={status} /></span>
      {thumbnail}
      <ChevronRight aria-hidden="true" className="mt-2 size-[13px] shrink-0 text-muted-foreground transition-colors group-hover/card:text-foreground" />
    </button>
  </div>;
}
