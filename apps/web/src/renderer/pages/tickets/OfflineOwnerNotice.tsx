import { WifiOff } from 'lucide-react';
import { cn } from 'cn';
import { useNow } from '../../hooks/use-now';
import { DEVICE_OFFLINE_NOTICE, offlineOwnerLabel, type OfflineOwner } from '../../lib/offline-owner';

/**
 * The line every view of a ticket shows while the device it belongs to is offline: the device, when the workspace
 * last synced the ticket, and what stays unavailable until the device is back.
 */
export function OfflineOwnerNotice({ owner, className }: { owner: OfflineOwner; className?: string }) {
  const now = useNow();
  return <p role="status" data-device-offline="" className={cn('flex flex-wrap items-center gap-x-2 gap-y-0.5 rounded-lg bg-surface-container-low px-3 py-2 text-xs', className)}>
    <span className="inline-flex items-center gap-1.5 font-medium text-foreground">
      <WifiOff className="size-3.5 shrink-0" aria-hidden="true" />{offlineOwnerLabel(owner, now)}
    </span>
    <span className="text-muted-foreground">{DEVICE_OFFLINE_NOTICE}</span>
  </p>;
}
