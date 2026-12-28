import { useState, type ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';
import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { cn } from 'cn';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { CollapseAllButton } from '../../components/CollapseAllButton';
import { ColumnActions, ColumnSubtitle } from '../../components/page';
import { Button } from '../../components/ui/button';
import { shell } from '../../lib/desktop';
import { useShellLayout } from '../../lib/layout';
import { useDevices, usePendingTicketPatch } from '../../lib/queries';
import { patchTree } from '../../lib/workspace-writes';
import { ticketTreeQuery } from '../../lib/ticket-queries';
import { CreateTicketButton } from './CreateTicketButton';
import { IntentTree } from './IntentTree';
import { useIntentTreeCollapse } from './intent-tree-collapse';
import { IntentFilters } from './TicketFilters';
import { ticketLiveness, type BoardTicket, type ProjectJump, type TicketLiveness } from './model';
import type { TicketQueueRow } from '@wrenyard/protocol/workspace';

const toolbarButtonClass = 'h-7 w-full justify-center gap-1.5 rounded-md border border-border/80 bg-surface-canvas px-2.5 text-xs font-medium text-muted-foreground hover:bg-surface-container hover:text-foreground';

export function BoardPage({ tickets, generation, workspacePath, projectJump, api = shell, registered = [], onboarding }: {
  registered?: readonly string[]; onboarding?: ReactNode;
  api?: WorkspaceBridge; tickets: readonly (BoardTicket | TicketQueueRow)[]; generation: number; workspacePath?: string; projectJump?: ProjectJump;
}) {
  const compact = useShellLayout() === 'compact';
  const [includeArchived, setIncludeArchived] = useState(false);
  const [lastJump, setLastJump] = useState<ProjectJump>();
  if (projectJump && 'storyKey' in projectJump && projectJump !== lastJump) {
    setLastJump(projectJump);
    if (projectJump.archived) setIncludeArchived(true);
  }
  const pendingPatch = usePendingTicketPatch();
  const tree = useQuery({ ...ticketTreeQuery(api.ticket, generation, includeArchived),
    select: data => patchTree(data, pendingPatch),
    placeholderData: (previous, query) => query?.queryKey[1] === generation ? previous : undefined });
  const collapse = useIntentTreeCollapse(includeArchived, workspacePath);
  const devices = useDevices();
  const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]));
  const livenessByKey = new Map<string, TicketLiveness>();
  const projects = new Set<string>();
  for (const ticket of tickets) {
    if (ticket.project) projects.add(ticket.project);
    const liveness = ticketLiveness(ticket, devices);
    if (liveness.offline || liveness.pause) livenessByKey.set(ticket.key, liveness);
  }
  const sortedProjects = [...projects].sort();
  const compactCreate = <CreateTicketButton api={api} generation={generation} defaultType="story" projects={sortedProjects} />;
  return <>
    <IntentTree key={generation} api={api} generation={generation} tree={tree} ticketsByKey={byKey} registered={registered} onboarding={onboarding}
      collapse={collapse} livenessByKey={livenessByKey} includeArchived={includeArchived} projectJump={projectJump}
      actions={(count, expanded) => {
        const collapseLabel = expanded ? '全部收起' : '全部展开';
        const CollapseIcon = expanded ? ChevronsDownUp : ChevronsUpDown;
        return <>
          {!compact && <ColumnSubtitle>
            <span data-project-count="" className="text-xs tabular-nums text-muted-foreground">{count} 张单据</span>
          </ColumnSubtitle>}
          <ColumnActions>
            {compact ? <div className={cn('flex items-center gap-1.5 [&_button]:min-h-11 [&_button]:min-w-11')}>
              <IntentFilters includeArchived={includeArchived} onArchiveToggle={() => setIncludeArchived(value => !value)} />
              <CollapseAllButton expanded={expanded} onToggle={() => collapse.setAllNodes(expanded)} />
            </div> : <div className="flex items-center justify-end">
              <div data-project-toolbar="" className="grid shrink-0 grid-cols-3 gap-1.5">
                <IntentFilters includeArchived={includeArchived} onArchiveToggle={() => setIncludeArchived(value => !value)}
                  showIcon className={toolbarButtonClass} />
                <Button variant="outline" size="sm" aria-label={collapseLabel} className={toolbarButtonClass}
                  onClick={() => collapse.setAllNodes(expanded)}>
                  <CollapseIcon className="size-3.5" aria-hidden="true" />
                  <span>{collapseLabel}</span>
                </Button>
                <CreateTicketButton api={api} generation={generation} defaultType="story" projects={sortedProjects}
                  label="新建单据" icon className={toolbarButtonClass} />
              </div>
            </div>}
          </ColumnActions>
        </>;
      }} />
    {compact && compactCreate}
  </>;
}
