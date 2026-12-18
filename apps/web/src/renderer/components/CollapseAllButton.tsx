import { ChevronsDownUp, ChevronsUpDown } from 'lucide-react';
import { Button } from './ui/button';
import { Tooltip, TooltipContent, TooltipTrigger } from './ui/tooltip';

export function CollapseAllButton({ expanded, disabled, onToggle }: {
  expanded: boolean; disabled?: boolean; onToggle: () => void;
}) {
  const label = expanded ? '全部收起' : '全部展开';
  const Icon = expanded ? ChevronsDownUp : ChevronsUpDown;
  return <Tooltip>
    <TooltipTrigger render={<Button variant="ghost" size="icon-sm" aria-label={label} disabled={disabled}
      className="border-0 text-muted-foreground" onClick={onToggle} />}><Icon /></TooltipTrigger>
    <TooltipContent side="bottom">{label}</TooltipContent>
  </Tooltip>;
}
