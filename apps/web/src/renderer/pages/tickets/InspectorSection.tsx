import { useState, type ReactNode } from 'react';
import { ChevronRight } from 'lucide-react';

export function InspectorSection({ name, count, action, children, collapsible = true, running }: {
  name: string; count: number | string; action?: ReactNode; children: ReactNode;
  collapsible?: boolean; running?: ReactNode;
}) {
  const storageKey = `wrenyard.ticket.section.${name}`;
  const [open, setOpen] = useState(() => {
    try { return window.localStorage.getItem(storageKey) !== 'closed'; } catch { return true; }
  });
  function remember(next: boolean) {
    setOpen(next);
    try { window.localStorage.setItem(storageKey, next ? 'open' : 'closed'); } catch { /* Storage may be disabled. */ }
  }
  const title = <>{name}<span className="font-mono text-[11px] tabular-nums text-muted-foreground">{count}</span>{running}</>;
  if (!collapsible) return <section data-section={name} aria-label={name} className="w-full min-w-0 space-y-1 contain-inline-size">
    <header className="flex min-h-8 items-center justify-between">
      <h3 className="flex items-center gap-1.5 text-[13px] font-medium">{title}</h3>
      {action}
    </header>
    {children}
  </section>;
  return <details data-section={name} aria-label={name} open={open} className="group/inspector min-w-0"
    onToggle={event => { if (event.currentTarget.open !== open) remember(event.currentTarget.open); }}>
    <summary onClick={event => { event.preventDefault(); remember(!open); }}
      className="flex min-h-8 cursor-pointer list-none items-center gap-1.5 text-[13px] font-medium marker:hidden">
      <ChevronRight className="size-3.5 shrink-0 text-muted-foreground group-open/inspector:rotate-90" aria-hidden="true" />
      {title}
      {action && <span className="ml-auto" onClick={event => { event.stopPropagation(); remember(true); }}>{action}</span>}
    </summary>
    <div className="min-w-0 pt-1">{children}</div>
  </details>;
}

export function InspectorRows({ children, label }: { children: ReactNode; label: string }) {
  return <ul aria-label={label} className="min-w-0 space-y-0.5 [&_button]:rounded-md [&_button]:hover:bg-surface-container-low">{children}</ul>;
}
