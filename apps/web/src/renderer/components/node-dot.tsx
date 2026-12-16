import { StatusDot } from './status-label';

export const RPC_UNREACHABLE = 'RPC 不可达';

export function NodeDot({ online, rpcUnreachable, className }: { online: boolean; rpcUnreachable?: boolean; className?: string }) {
  return <StatusDot data-device-dot="" tone={!online ? 'muted' : rpcUnreachable ? 'warning' : 'active'} className={className} />;
}
