import { useState, type ReactNode } from 'react';
import { cn } from 'cn';
import { PROPOSAL_LABELS, proposalImpact, proposalSummary, type ProposalDecision } from '@wrenyard/protocol/channel';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { cardSurfaces } from '../../lib/card-surfaces';
import { useShellLayout } from '../../lib/layout';
import { DEVICE_OFFLINE_NOTICE, type OfflineOwner } from '../../lib/offline-owner';
import { BotReply } from './BotReply';
import { OfflineOwnerNotice } from './OfflineOwnerNotice';
import { useIntentMutation } from './IntentLock';

type Ticket = WorkspaceResult<'ticket.get'>;
type Proposal = NonNullable<Ticket['proposals']>[number];
type Spec = NonNullable<Proposal['changes']['spec_tests']>[number];
const specFields = ['feature', 'rule', 'rule_description', 'example', 'kind', 'command', 'spec_path'] as const;

function specChanges(proposal: Proposal) {
  const before = new Map(proposal.original.spec_tests?.map(item => [item.id, item]));
  const after = new Map(proposal.changes.spec_tests?.map(item => [item.id, item]));
  const added: Spec[] = [], updated: { before: Spec; after: Spec }[] = [], removed: Spec[] = [];
  if (proposal.changes.spec_tests) {
    for (const [id, item] of after) {
      const original = before.get(id);
      if (!original) added.push(item);
      else if (specFields.some(field => item[field] !== original[field])) updated.push({ before: original, after: item });
    }
    for (const [id, item] of before) if (!after.has(id)) removed.push(item);
  }
  return { added, updated, removed };
}

function specChangeCount({ added, updated, removed }: ReturnType<typeof specChanges>) {
  const parts = [[added.length, '新增'], [updated.length, '修改'], [removed.length, '删除']] as const;
  const counts = parts.filter(([count]) => count).map(([count, label]) => `${label} ${count} 条`);
  return counts.length ? `验收项${counts.join('、')}` : '';
}

function proposalExplanation(proposal: Proposal) {
  return proposalImpact(proposal) ?? [proposal.changes.title !== undefined && '改了标题',
    proposal.changes.description !== undefined && '改了描述', specChangeCount(specChanges(proposal))].filter(Boolean).join('；');
}

export function ProposalDetails({ proposal }: { proposal: Proposal }) {
  const [open, setOpen] = useState(false);
  return <details className="mt-3" onToggle={event => setOpen(event.currentTarget.open)}>
    <summary className="cursor-pointer text-xs text-muted-foreground">查看修改前后原文</summary>
    {open && <OriginalText proposal={proposal} />}
  </details>;
}

function OriginalText({ proposal }: { proposal: Proposal }) {
  const { original, changes, reason } = proposal;
  const specs = specChanges(proposal);
  const count = specChangeCount(specs);
  return <div className="mt-3 space-y-3 text-xs wrap-anywhere">
    {(['title', 'description'] as const).map(field => changes[field] === undefined ? null : <section key={field} className="space-y-2">
      <h4 className="font-medium">{field === 'title' ? '标题' : '描述'}</h4>
      <div><p className="text-muted-foreground">修改前</p><p className="select-text whitespace-pre-wrap">{original[field] || '（空白）'}</p></div>
      <div><p className="text-muted-foreground">修改后</p><p className="select-text whitespace-pre-wrap">{changes[field] || '（空白）'}</p></div>
    </section>)}
    {count && <section className="space-y-2">
      <h4 className="font-medium">{count}</h4>
      {specs.added.length > 0 && <SpecGroup label="新增">{specs.added.map(item => <li key={item.id}>{item.feature} · {item.example}</li>)}</SpecGroup>}
      {specs.updated.length > 0 && <SpecGroup label="修改">{specs.updated.map(({ before, after }) => <li key={after.id}>
        {after.feature} · {after.example}<p className="text-muted-foreground">原为：{before.example}</p>
      </li>)}</SpecGroup>}
      {specs.removed.length > 0 && <SpecGroup label="删除">{specs.removed.map(item => <li key={item.id}>{item.feature} · {item.example}</li>)}</SpecGroup>}
    </section>}
    <section><h4 className="font-medium">修改理由</h4><p className="select-text whitespace-pre-wrap">{reason}</p></section>
  </div>;
}

function SpecGroup({ label, children }: { label: string; children: ReactNode }) {
  return <div><p className="text-muted-foreground">{label}</p><ul className="space-y-1">{children}</ul></div>;
}

function proposalStatus({ status, resolution }: Proposal) {
  if (status === 'stale') return '已过期：需求已被修改';
  if (status === 'rejected') return `已${PROPOSAL_LABELS.reject}`;
  if (status === 'accepted') return `已${PROPOSAL_LABELS[resolution ?? 'accept']}`;
  return '待处理';
}

export function ProposalReview({ proposal, generation, ticket, resolve, sendReply, refresh, surface = 'card', offline }: {
  proposal: Proposal; generation: number; ticket: Pick<Ticket, 'key' | 'title'>;
  resolve?: (decision: ProposalDecision) => Promise<unknown>; sendReply?: (text: string) => Promise<unknown>;
  refresh?: () => Promise<unknown>; surface?: keyof typeof cardSurfaces;
  /** The offline device of the ticket: a decision waits for it. */
  offline?: OfflineOwner;
}) {
  const compact = useShellLayout() === 'compact';
  const mutation = useIntentMutation(generation, ticket.key, refresh);
  const explanation = proposalExplanation(proposal);
  const actionClass = `min-w-0 rounded-lg px-3 py-2 font-medium disabled:opacity-50 ${compact ? 'min-h-11' : ''}`;
  const run = (decision: ProposalDecision) => { if (resolve) mutation.mutate(() => resolve(decision)); };
  const waiting = mutation.isPending || !!offline;
  const hint = offline ? DEVICE_OFFLINE_NOTICE : undefined;
  return <article data-surface={surface} className={cn('min-w-0 space-y-3 p-4 text-sm', cardSurfaces[surface])}>
    {/* The workbench already names the offline device above the card. */}
    {offline && surface === 'card' && <OfflineOwnerNotice owner={offline} />}
    <header className="flex items-start justify-between gap-2">
      <h3 className="min-w-0 font-semibold wrap-anywhere">{proposalSummary(proposal, ticket.title)}</h3>
    </header>
    {explanation && <p aria-label="提案说明" className="select-text break-words">{explanation}</p>}
    {proposal.status === 'pending' && resolve ? <div className={compact ? 'space-y-1' : 'flex flex-wrap items-center gap-2'}>
      <div className={compact ? 'grid grid-cols-2 gap-2' : 'flex flex-wrap gap-2'}>
        <button type="button" className={`${actionClass} bg-primary text-primary-foreground hover:bg-primary/92`}
          disabled={waiting} title={hint} onClick={() => run('accept')}>{PROPOSAL_LABELS.accept}</button>
        <button type="button" className={`${actionClass} bg-surface-container hover:bg-surface-container-high`}
          disabled={waiting} title={hint} onClick={() => run('reject')}>{PROPOSAL_LABELS.reject}</button>
      </div>
      <button type="button" className={`${actionClass} ml-auto block text-xs text-muted-foreground hover:bg-surface-container hover:text-foreground`}
        disabled={waiting} title={hint} onClick={() => run('accept_and_lock')}>{PROPOSAL_LABELS.accept_and_lock}</button>
    </div> : <p className="text-xs text-muted-foreground">{proposalStatus(proposal)}</p>}
    {sendReply && <BotReply singleLine send={sendReply} refresh={refresh} offline={offline} />}
  </article>;
}
