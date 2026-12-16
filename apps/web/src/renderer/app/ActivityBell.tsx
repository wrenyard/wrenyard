import { Bell } from 'lucide-react';

export function ActivityBell({ unreadCount }: { unreadCount: number }) {
  return <>
    <Bell aria-hidden="true" />
    {unreadCount > 0 && <span data-activity-badge className="pointer-events-none absolute right-1 top-1 size-1.5 rounded-full bg-destructive" aria-hidden="true" />}
  </>;
}
