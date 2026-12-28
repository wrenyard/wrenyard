import { GitBranch, ListChecks, MessagesSquare, Workflow } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import type { ShellPage } from '@/shell-contract';

/** Canonical shell page navigation entry. */
export interface ShellNavItem {
  id: ShellPage;
  label: string;
  icon: LucideIcon;
}

/**
 * Primary navigation shared by the icon rail and mobile tab bar.
 */
export const PRIMARY_NAV = [
  { id: 'work', label: '工作', icon: ListChecks },
  { id: 'projects', label: '项目', icon: GitBranch },
  { id: 'channel', label: '频道', icon: MessagesSquare },
  { id: 'automation', label: '自动化', icon: Workflow },
] as const satisfies readonly ShellNavItem[];

export type PrimaryPage = typeof PRIMARY_NAV[number]['id'];
export function primaryPage(page: ShellPage): PrimaryPage | undefined {
  if (page === 'dm') return 'channel';
  return PRIMARY_NAV.find(item => item.id === page)?.id;
}
