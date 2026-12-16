import { useState } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { cn } from 'cn';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from '../../components/ui/tooltip';
import { shell } from '../../lib/desktop';
import { useShellLayout } from '../../lib/layout';
import { useDevices, usePendingTicketPatch } from '../../lib/queries';
import { patchTree } from '../../lib/workspace-writes';
import { CreateTicketButton } from './CreateTicketButton';
import { IntentTree } from './IntentTree';
import { useIntentTreeCollapse } from './intent-tree-collapse';
import { IntentFilters, TicketFilters, ticketField, columnHeaderPill, useTicketFilters } from './TicketFilters';
import { ticketLiveness, type BoardTicket, type ProjectJump, type TicketLiveness } from './model';
import type { TicketQueueRow } from '@wrenyard/protocol/workspace';

export function BoardPage({ tickets, generation, projectJump, api = shell }: {
  api?: WorkspaceBridge; tickets: readonly (BoardTicket | TicketQueueRow)[]; generation: number; projectJump?: ProjectJump;
}) {
  const compact = useShellLayout() === 'compact';
  const filters = useTicketFilters(tickets);
  const [includeArchived, setIncludeArchived] = useState(false);
  const [lastJump, setLastJump] = useState<ProjectJump>();
  if (projectJump && 'storyKey' in projectJump && projectJump !== lastJump) {
    setLastJump(projectJump);
    if (projectJump.archived) setIncludeArchived(true);
    filters.reveal(projectJump.storyKey);
  }
  const pendingPatch = usePendingTicketPatch();
  const tree = useQuery({ queryKey: ['workspace', generation, 'intent-tree', { includeArchived }],
    queryFn: () => api.ticket.tree({ includeArchived }), refetchInterval: 3000,
    select: data => patchTree(data, pendingPatch),
    placeholderData: (previous, query) => query?.queryKey[1] === generation ? previous : undefined });
  const filtering = !!filters.search.trim() || filters.status !== 'all' || filters.project !== undefined;
  const collapse = useIntentTreeCollapse(filtering || includeArchived ? JSON.stringify([filters.search.trim(), filters.status, filters.selection, includeArchived]) : undefined);
  const devices = useDevices();
  const livenessByKey = new Map<string, TicketLiveness>();
  for (const ticket of tickets) {
    const liveness = ticketLiveness(ticket, devices);
    if (liveness.agents.length || liveness.offline || liveness.pause) livenessByKey.set(ticket.key, liveness);
  }
  return <IntentTree key={generation} api={api.ticket} generation={generation} tree={tree}
    visibleKeys={new Set(filters.matches.map(ticket => ticket.key))} filtering={filtering} collapse={collapse} livenessByKey={livenessByKey}
    includeArchived={includeArchived} projectJump={projectJump}
    projectsByKey={new Map(tickets.map(ticket => [ticket.key, ticket.project]))}
    actions={count => <TicketFilters filters={filters} count={count} extraActive={includeArchived} action={<CreateTicketButton api={api} generation={generation}
      defaultType="story" project={filters.project} projects={filters.projects} />}>
      <IntentFilters includeArchived={includeArchived} onArchiveToggle={() => setIncludeArchived(value => !value)} />
      <div role="group" aria-label="意图树折叠" className={cn('flex shrink-0 items-center', compact ? 'gap-1' : 'gap-0.5')}>
        {([['全部收起', true, ChevronsDownUp], ['全部展开', false, ChevronsUpDown]] as const).map(([label, collapsed, Icon]) => {
          const toggle = () => collapse.setAllNodes(collapsed);
          return compact
            ? <button key={label} type="button" onClick={toggle} className={cn(ticketField, 'inline-flex items-center gap-1')}>
              <Icon size={14} aria-hidden="true" />{label}</button>
            : <Tooltip key={label}>
              <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={label}
                className={cn(columnHeaderPill, 'border-0 text-muted-foreground')} onClick={toggle} />}><Icon /></TooltipTrigger>
              <TooltipContent side="bottom">{label}</TooltipContent>
            </Tooltip>;
        })}
      </div>
    </TicketFilters>} />;
}
