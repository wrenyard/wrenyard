import { queryOptions, useQuery } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import type { TicketDiffScope } from '@wrenyard/protocol/workspace';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { DiffStat } from '../../components/diff-lines';
import { DEVICE_OFFLINE_NOTICE, isNodeOffline, requestFailure, type OfflineOwner } from '../../lib/offline-owner';
import { pushSidePanel } from '../../lib/side-panel';
import { InspectorRows, InspectorSection } from './InspectorSection';

type Ticket = WorkspaceResult<'ticket.get'>;
export type TicketChanges = WorkspaceResult<'ticket.changes'>;
export type DiffSelection = { scope: TicketDiffScope; commit?: string };

const refreshMs = 10_000;
const fileLimit = 10;

/** The changes of an execution ticket, read on its owning device. A ticket in progress is read again every 10 seconds. */
export function ticketChangesQuery(api: WorkspaceBridge['ticket'], generation: number, ticketKey: string, live: boolean) {
  return queryOptions({
    queryKey: ['workspace', generation, 'ticket', ticketKey, 'changes'], queryFn: ({ signal }) => api.changes({ key: ticketKey }, signal),
    retry: false, staleTime: refreshMs, refetchOnWindowFocus: false, refetchOnReconnect: false, refetchInterval: live ? refreshMs : false,
  });
}

/** Whether a ticket ever had a worktree, a branch or a delivered commit. One that never started has no changes to read. */
export function hasStarted(ticket: Pick<Ticket, 'meta'>): boolean {
  const meta = ticket.meta;
  return !!meta && !!(meta.worktree_id || meta.branch || meta.commit || meta.merged_branch);
}

/** The changes of a ticket. Nothing is asked while its owning device is offline, or before the ticket starts. */
export function useTicketChanges(api: WorkspaceBridge, generation: number, ticket: Ticket | undefined, enabled: boolean) {
  const live = ticket?.status === 'in_progress' || ticket?.status === 'in_review';
  const readable = !!ticket && hasStarted(ticket);
  return useQuery({ ...ticketChangesQuery(api.ticket, generation, ticket?.key ?? '', readable && live), enabled: enabled && readable });
}

/** Whether the daemon read changes that the diff view can show. */
export function canShowDiff(changes: TicketChanges | undefined): changes is TicketChanges & { source: 'worktree' | 'delivered' | 'branch' } {
  return !!changes && (changes.source === 'worktree' || changes.source === 'delivered' || changes.source === 'branch');
}

/** Why a ticket has no diff to open; undefined while it has one. */
export function changeSourceNotice(changes: TicketChanges): ReactNode {
  if (changes.source === 'follows_parent') return '随父单执行';
  if (changes.source !== 'unavailable') return undefined;
  if (changes.notice === 'branch_missing' || changes.notice === 'objects_missing') return '变更已不在仓库中';
  if (changes.notice === 'not_owner') return '请在归属设备上查看变更';
  return '无法读取变更';
}

/** What a failed read shows. The daemon reports a Git failure and a timeout alike as `vcs_error`. */
export function readFailure(error: unknown, fallback: string): string {
  if (isNodeOffline(error)) return DEVICE_OFFLINE_NOTICE;
  if (error && typeof error === 'object' && 'code' in error && error.code === 'vcs_error') {
    return error instanceof Error && /timed out/i.test(error.message) ? '读取变更超时，请重试' : '无法读取变更，请重试';
  }
  return requestFailure(error, fallback);
}

/** Open a scope above the ticket, optionally at a repository-relative path. */
export function openTicketDiff(ticketKey: string, generation: number, selection: DiffSelection & { file?: string } = { scope: 'all' }) {
  const { scope, ...target } = selection;
  pushSidePanel({ view: 'ticket-diff', ticketKey, generation, ...target, ...(scope !== 'all' && { scope }) });
}

/** A failed read with its reason and a retry; an offline device has nothing to retry until it is back. */
export function ReadError({ error, fallback, onRetry }: { error: unknown; fallback: string; onRetry: () => void }) {
  return <p role="alert" className="text-xs text-destructive">{readFailure(error, fallback)}
    {!isNodeOffline(error) && <button type="button" className="ml-1 text-primary hover:underline" onClick={onRetry}>重试</button>}
  </p>;
}

/** File links open the full ticket diff at the repository-relative path. */
export function TicketChangesSection({ tabbed, ticket, api, generation, offline }: {
  tabbed: boolean; ticket: Ticket; api: WorkspaceBridge; generation: number; offline?: OfflineOwner;
}) {
  const section = { name: '变更', collapsible: !tabbed };
  const parent = ticket.story_key;
  const changes = useTicketChanges(api, generation, ticket, !offline && !parent);
  const data = changes.data;
  // A subtask that runs with its parent has no changes of its own.
  if (parent) return <InspectorSection {...section} count="">
    <p className="text-xs text-muted-foreground">随父单执行</p>
    <button type="button" className="min-h-11 text-primary hover:underline" onClick={() => pushSidePanel({ view: 'ticket', ticketKey: parent, generation })}>
      打开执行父单 {parent}
    </button>
  </InspectorSection>;
  // While the record is unread the section waits, so that a project without Git never shows it.
  if (!offline && !changes.isError && !data) {
    return tabbed ? <InspectorSection {...section} count={0}><p className="py-8 text-center text-xs text-muted-foreground">暂无变更</p></InspectorSection> : null;
  }
  if (offline || changes.isError || !data) {
    // The ticket record still names the branch and the final commit it was left with.
    const recorded = [ticket.meta?.branch, ticket.meta?.commit?.slice(0, 7)].filter(Boolean).join(' · ');
    return <InspectorSection {...section} count="">
      {offline && <p className="text-xs text-muted-foreground">{DEVICE_OFFLINE_NOTICE}</p>}
      {changes.isError && <ReadError error={changes.error} fallback="无法读取变更：" onRetry={() => void changes.refetch()} />}
      {recorded && <p className="wrap-anywhere font-mono text-[11px] text-muted-foreground">{recorded}</p>}
    </InspectorSection>;
  }
  const dirty = data.worktree?.state === 'dirty';
  const files = dirty && !data.commits.length && !data.files.length ? data.uncommittedFiles ?? [] : data.files;
  const fileCount = data.totals.files || files.length;
  const empty = canShowDiff(data) && !data.worktree && !fileCount && !data.commits.length;
  const notice = changeSourceNotice(data);
  if (data.source === 'none' || empty) {
    return tabbed ? <InspectorSection {...section} count={0}><p className="py-8 text-center text-xs text-muted-foreground">暂无变更</p></InspectorSection> : null;
  }
  if (notice || !canShowDiff(data)) {
    return <InspectorSection {...section} count={fileCount}><p role="status" className="text-xs text-muted-foreground">{notice}</p></InspectorSection>;
  }
  const visibleFiles = files.slice(0, fileLimit);
  const remaining = fileCount - visibleFiles.length;
  const { additions, deletions } = data.totals;
  const totals = (additions > 0 || deletions > 0) && <button type="button" aria-label="查看全部变更的 Diff"
    className="flex min-h-7 items-center rounded-sm px-1 hover:bg-surface-container"
    onClickCapture={event => {
      event.preventDefault();
      event.stopPropagation();
      openTicketDiff(ticket.key, generation, { scope: 'all' });
    }}>
    <DiffStat additions={additions} deletions={deletions} />
  </button>;
  return <InspectorSection {...section} count={fileCount} action={totals}>
    {data.notice === 'legacy_delivery' && <p className="pt-1 text-xs text-muted-foreground">此单据合入时没有记录基准，只显示最后一个提交。</p>}
    {!dirty && !data.commits.length && !fileCount && <p className="text-xs text-muted-foreground">工作树干净</p>}
    <InspectorRows label="变更文件">
      {visibleFiles.map(file => <li key={file.path}>
        <button type="button" title={file.path}
          className="flex min-h-7 w-full items-center gap-2 px-1 text-left text-xs pointer-coarse:min-h-11"
          onClick={() => openTicketDiff(ticket.key, generation, { scope: 'all', file: file.path })}>
          <span className="flex-1 truncate">{file.path.slice(file.path.lastIndexOf('/') + 1)}</span>
          <DiffStat additions={file.additions} deletions={file.deletions} />
        </button>
      </li>)}
      {remaining > 0 && <li>
        <button type="button" onClick={() => openTicketDiff(ticket.key, generation)}
          className="min-h-7 w-full px-1 text-left text-xs text-primary hover:underline pointer-coarse:min-h-11">
          还有 {remaining} 个文件
        </button>
      </li>}
    </InspectorRows>
  </InspectorSection>;
}
