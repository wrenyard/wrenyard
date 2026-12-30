import { useQuery } from '@tanstack/react-query';
import { canPlanTicket } from '@wrenyard/protocol/common';
import type { Nodes } from 'mdast';
import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { useState, type ReactElement } from 'react';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { StatusLabel } from '../../components/status-label';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '../../components/ui/hover-card';
import { ticketDetailQuery } from '../../lib/ticket-queries';
import { columnLabels, pauseReasonLabel } from '../board/model';
import { statusTone } from '../board/status';

function plainText(node: Nodes): string {
  if (node.type === 'text' || node.type === 'inlineCode' || node.type === 'code') return node.value;
  if (node.type === 'image' || node.type === 'imageReference') return node.alt ?? '';
  if (node.type === 'break') return ' ';
  if (!('children' in node)) return '';
  const block = ['root', 'blockquote', 'list', 'listItem', 'table', 'tableRow'].includes(node.type);
  return node.children.map(plainText).join(block ? ' ' : '');
}

function PreviewDetails({ ticket }: { ticket: WorkspaceResult<'ticket.get'> }) {
  const summary = ticket.human_input?.trim() || plainText(fromMarkdown(ticket.description, {
    extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()],
  })).trim();
  const progress = canPlanTicket(ticket.type) && ticket.progress;
  return <>
    <div className="flex items-center gap-2 text-xs text-muted-foreground">
      <span className="rounded bg-surface-container px-1.5 py-0.5 font-medium">{ticket.type[0].toUpperCase() + ticket.type.slice(1)}</span>
      <span className="mr-auto truncate font-mono">{ticket.key}</span>
      {ticket.upstream_paused ? <StatusLabel tone="muted" label={pauseReasonLabel(ticket.upstream_paused)} />
        : <StatusLabel tone={statusTone(ticket.status)} label={columnLabels[ticket.status]} />}
      {progress && progress.total > 0 && <span className="font-mono tabular-nums">{progress.completed}/{progress.total}</span>}
    </div>
    <h4 className="line-clamp-2 font-semibold leading-5">{ticket.title}</h4>
    {summary && <p className="line-clamp-3 text-xs leading-5 text-muted-foreground">{summary}</p>}
  </>;
}

export function AncestorPreview({ api, generation, ticketKey, children }: {
  api: WorkspaceBridge['ticket']; generation: number; ticketKey: string; children: ReactElement;
}) {
  const [open, setOpen] = useState(false);
  const { data, isError } = useQuery({ ...ticketDetailQuery(api, generation, ticketKey), enabled: open });
  return <HoverCard open={open} onOpenChange={setOpen}>
    <HoverCardTrigger render={children} delay={data ? 0 : 200} closeDelay={0} />
    <HoverCardContent align="start" alignOffset={0} sideOffset={8} className="w-80 max-w-(--available-width) space-y-2 wrap-anywhere">
      {data ? <PreviewDetails ticket={data} /> : <p role="status" className="text-xs text-muted-foreground">
        {isError ? `无法读取单据 ${ticketKey}` : '正在读取单据…'}
      </p>}
    </HoverCardContent>
  </HoverCard>;
}
