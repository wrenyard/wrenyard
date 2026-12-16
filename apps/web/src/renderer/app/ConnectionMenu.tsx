import { Globe, Laptop, Network, Waypoints } from 'lucide-react';
import { useState } from 'react';
import { StatusDot } from '../components/status-label';
import { RsiUpdateIndicator, useRsiUpdate } from './RsiUpdateIndicator';
import type { Workspace } from './useWorkspace';
import { cn } from 'cn';
import { NodeDot, RPC_UNREACHABLE } from '../components/node-dot';
import { Popover, PopoverContent, PopoverTrigger } from '../components/ui/popover';
import { NO_NODE } from '../lib/connection-profiles';
import { formatNodeRoute, formatNodeVersion } from '../lib/format';
import { nodeKey } from '../lib/node-identity';
import { transport, type NodeState } from '../lib/node-transport';
import { useNodes } from '../lib/queries';

export function ConnectionBadge({ online, rpcUnreachable, version }: Pick<NodeState, 'online' | 'rpcUnreachable' | 'version'>) {
  return <>
    <NodeDot online={online} rpcUnreachable={rpcUnreachable} />
    {rpcUnreachable && <span className="shrink-0 text-warning">{RPC_UNREACHABLE}</span>}
    {version && <span className="min-w-0 truncate font-mono text-[11px] text-muted-foreground tabular-nums" title={version}>{version}</span>}
    {!online && !version && <span className="text-muted-foreground">离线</span>}
  </>;
}

const routeIcons = { local: Laptop, lan: Network, direct: Globe, mesh: Waypoints };

export function NodeStatusRow({ node }: { node: NodeState }) {
  const status = !node.online ? '离线' : node.rpcUnreachable ? RPC_UNREACHABLE : '在线';
  const RouteIcon = node.online && node.route ? routeIcons[node.route] : null;
  const routeLabel = node.route === 'mesh' ? 'Mesh 转发' : formatNodeRoute(node);
  return <li data-device-online={node.online} aria-label={`${node.name} · ${status}`} className="flex h-8 items-center gap-2 rounded-lg px-2 text-xs">
    <NodeDot online={node.online} rpcUnreachable={node.rpcUnreachable} />
    <span className={cn('min-w-0 flex-1 truncate', !node.online && 'text-muted-foreground')} title={node.name}>{node.name}</span>
    {node.rpcUnreachable && <span className="shrink-0 text-warning">{RPC_UNREACHABLE}</span>}
    {RouteIcon && <span role="img" aria-label={routeLabel} title={routeLabel} className="shrink-0 text-muted-foreground">
      <RouteIcon size={14} aria-hidden="true" />
    </span>}
  </li>;
}

export function ConnectionMenu({ rail = false, workspace }: { rail?: boolean; workspace?: Workspace } = {}) {
  const nodes = useNodes();
  const [open, setOpen] = useState(false);
  const online = nodes.some(node => node.online);
  const rpcUnreachable = nodes.some(node => node.rpcUnreachable);
  const version = formatNodeVersion(transport.primary()?.version);
  const update = useRsiUpdate(Boolean(workspace?.enabled), workspace?.generation ?? 0, open);
  const failed = update?.available && update.status.phase === 'failed';
  const show = () => { setOpen(true); void transport.refresh(); };
  return <Popover open={open} onOpenChange={next => { if (next) show(); else setOpen(false); }}>
    <PopoverTrigger openOnHover={rail} title={rpcUnreachable ? RPC_UNREACHABLE : '节点状态'} className={cn('relative flex items-center rounded-lg hover:bg-sidebar-accent',
      rail ? 'size-8 justify-center' : 'min-h-11 min-w-0 flex-1 gap-1.5 px-2 text-xs')} aria-label="节点状态"
      aria-description={[rpcUnreachable ? RPC_UNREACHABLE : online ? '在线' : '离线', version, failed && '更新失败'].filter(Boolean).join(' · ')}>
      {rail ? <span className="grid size-[15px] place-items-center rounded-full border border-current text-muted-foreground"><NodeDot online={online} rpcUnreachable={rpcUnreachable} /></span>
        : <ConnectionBadge online={online} rpcUnreachable={rpcUnreachable} version={version} />}
      {failed && <StatusDot data-rsi-update-dot="" className="absolute right-0.5 top-0.5" tone="danger" />}
    </PopoverTrigger>
    <PopoverContent align={rail ? 'end' : 'start'} side={rail ? 'right' : 'top'} sideOffset={rail ? 12 : 4} aria-label="节点"
      className="max-h-[80dvh] w-80 max-w-[calc(100vw-2rem)] gap-0 overflow-auto p-2">
      {version && <p className="px-2 py-1.5 font-mono text-xs text-muted-foreground">{version}</p>}
      {nodes.length === 0
        ? <p data-node-empty="" className="px-2 text-xs text-muted-foreground">{NO_NODE}</p>
        : <ul aria-label="节点列表" className="flex flex-col gap-0.5">{nodes.map(node => <NodeStatusRow key={nodeKey(node)} node={node} />)}</ul>}
      {workspace && <RsiUpdateIndicator result={update} router={workspace.router.isError ? undefined : workspace.router.data}
        onOpenTicket={key => { setOpen(false); workspace.openTicket(key); }} />}
    </PopoverContent>
  </Popover>;
}
