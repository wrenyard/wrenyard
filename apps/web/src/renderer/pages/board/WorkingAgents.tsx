import { Activity, WifiOff } from 'lucide-react';
import { WorkStatusIcon } from '../../components/WorkStatusIcon';
import type { workStatus } from './model';
import { StatusDot } from '../../components/status-label';
import { useNow } from '../../hooks/use-now';
import { DEVICE_OFFLINE_NOTICE, offlineOwnerLabel, offlineOwnerShortLabel, type OfflineOwner } from '../../lib/offline-owner';
import { AGENT_ICONS, AGENT_LABELS, type AgentKey } from '../../lib/agent-icons';

export type RunningWork = AgentKey | 'automation' | { status: ReturnType<typeof workStatus> };

/** `B 离线 · 上次同步 30 分钟前`: what a ticket shows in place of work while the device it belongs to is offline. */
function OfflineDevice({ owner, compact }: { owner: OfflineOwner; compact: boolean }) {
  const now = useNow();
  const label = offlineOwnerLabel(owner, now);
  return <span data-device-offline="" role="img" aria-label={label} title={DEVICE_OFFLINE_NOTICE}
    className="inline-flex min-w-0 max-w-full items-center gap-1 text-xs text-muted-foreground">
    <WifiOff className="size-3.5 shrink-0" aria-hidden="true" />
    <span className="truncate">{compact ? offlineOwnerShortLabel(owner, now) : label}</span>
  </span>;
}

/** The agents working on a ticket, or its offline device while they cannot be seen. */
export function WorkingAgents({ agents, offline, compact = false }: {
  agents: readonly RunningWork[]; offline?: OfflineOwner; compact?: boolean;
}) {
  if (!agents.length) return offline ? <OfflineDevice owner={offline} compact={compact} /> : null;
  const limit = compact ? 1 : 3;
  const overflow = !compact && agents.length > limit &&
    <span aria-hidden="true" className="font-mono text-[10px] text-muted-foreground">+{agents.length - limit}</span>;
  if (!agents.every(agent => typeof agent === 'string')) {
    return <span className="inline-flex shrink-0 items-center gap-1">
      {agents.slice(0, limit).map((agent, index) => <WorkStatusIcon key={index}
        status={typeof agent === 'object' ? agent.status : agent === 'automation' ? 'working' : 'cooking'} />)}
      {overflow}
    </span>;
  }
  const first = agents[0];
  const label = agents.includes('automation') ? '单据运行中'
    : agents.length === 1 && first !== 'automation' ? `${AGENT_LABELS[first]} 正在工作` : `${agents.length} 个 Agent 正在工作`;
  return <span role="img" data-working-agents={agents.length} aria-label={label} title={label} className="inline-flex shrink-0 items-center gap-1">
    <span aria-hidden="true" className="inline-flex items-center -space-x-1">
      {agents.slice(0, limit).map((agent, index) => {
        return <span key={index} className="grid size-4.5 place-items-center rounded-sm border border-border bg-surface-container text-muted-foreground">
          {agent === 'automation' ? <Activity size={13} /> : <span className="size-3 bg-current mask-size-contain" style={{ maskImage: `url("${AGENT_ICONS[agent]}")` }} />}
        </span>;
      })}
    </span>
    <StatusDot tone="running" />
    {overflow}
  </span>;
}
