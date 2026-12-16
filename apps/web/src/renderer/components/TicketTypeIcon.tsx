import type { TicketType } from '@wrenyard/protocol/channel';
import { Bookmark, Bug, ListTree, SquareCheck, Zap, type LucideIcon } from 'lucide-react';

const ticketTypes = {
  epic: { icon: Zap, label: '史诗' },
  story: { icon: Bookmark, label: '故事' },
  task: { icon: SquareCheck, label: '任务' },
  bug: { icon: Bug, label: '缺陷' },
  subtask: { icon: ListTree, label: '子任务' },
} satisfies Record<TicketType, { icon: LucideIcon; label: string }>;

export function TicketTypeIcon({ type }: { type: TicketType }) {
  const { icon: Icon, label } = ticketTypes[type];
  return <Icon size={14} className="shrink-0" role="img" aria-label={label}><title>{label}</title></Icon>;
}
