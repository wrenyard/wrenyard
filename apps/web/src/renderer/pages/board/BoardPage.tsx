import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { cn } from 'cn';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { CollapseAllButton } from '../../components/CollapseAllButton';
import { ColumnActions, PageActions } from '../../components/page';
import { shell } from '../../lib/desktop';
import { useShellLayout } from '../../lib/layout';
import { useDevices, usePendingTicketPatch } from '../../lib/queries';
import { patchTree } from '../../lib/workspace-writes';
import { CreateTicketButton } from './CreateTicketButton';
import { IntentTree } from './IntentTree';
import { useIntentTreeCollapse } from './intent-tree-collapse';
import { IntentFilters } from './TicketFilters';
import { ticketLiveness, workStatus, type BoardTicket, type ProjectJump, type TicketLiveness } from './model';
import type { TicketQueueRow } from '@wrenyard/protocol/workspace';

export function BoardPage({ tickets, generation, projectJump, api = shell, registered = [], onboarding }: {
  registered?: readonly string[]; onboarding?: ReactNode;
  api?: WorkspaceBridge; tickets: readonly (BoardTicket | TicketQueueRow)[]; generation: number; projectJump?: ProjectJump;
}) {
  const compact = useShellLayout() === 'compact';
  const [includeArchived, setIncludeArchived] = useState(false);
  const [lastJump, setLastJump] = useState<ProjectJump>();
  if (projectJump && 'storyKey' in projectJump && projectJump !== lastJump) {
    setLastJump(projectJump);
    if (projectJump.archived) setIncludeArchived(true);
  }
  const pendingPatch = usePendingTicketPatch();
  const tree = useQuery({ queryKey: ['workspace', generation, 'intent-tree', { includeArchived }],
    queryFn: () => api.ticket.tree({ includeArchived }), refetchInterval: 3000,
    select: data => patchTree(data, pendingPatch),
    placeholderData: (previous, query) => query?.queryKey[1] === generation ? previous : undefined });
  const collapse = useIntentTreeCollapse(includeArchived);
  const devices = useDevices();
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]));
  const livenessByKey = new Map<string, TicketLiveness>();
  const projects = new Set<string>();
  for (const ticket of tickets) {
    if (ticket.project) projects.add(ticket.project);
    const liveness = ticketLiveness(ticket, devices);
    const status = workStatus(ticket, !!liveness.offline, byKey);
    if (typeof status === 'object' || status === 'blocked' || ('activeKind' in ticket && status === ticket.activeKind)) {
      liveness.agents = [{ status }];
    }
    if (liveness.agents.length || liveness.offline || liveness.pause) livenessByKey.set(ticket.key, liveness);
  }
  const create = <CreateTicketButton api={api} generation={generation} defaultType="story" projects={[...projects].sort()} />;
  return <>
    <IntentTree key={generation} api={api} generation={generation} tree={tree} registered={registered} onboarding={onboarding}
      collapse={collapse} livenessByKey={livenessByKey} includeArchived={includeArchived} projectJump={projectJump}
      projectsByKey={new Map(tickets.map(ticket => [ticket.key, ticket.project]))}
      actions={(count, expanded) => <ColumnActions>
        <div className={cn('flex items-center gap-1.5', compact && '[&_button]:min-h-11 [&_button]:min-w-11')}>
          <IntentFilters includeArchived={includeArchived} onArchiveToggle={() => setIncludeArchived(value => !value)} />
          <CollapseAllButton expanded={expanded} onToggle={() => collapse.setAllNodes(expanded)} />
          {!compact && <>
            <span className="hidden pl-2 text-xs tabular-nums text-muted-foreground @min-[400px]/column-header:inline">{count} 张单据</span>
            <PageActions>{create}</PageActions>
          </>}
        </div>
      </ColumnActions>} />
    {compact && create}
  </>;
}
