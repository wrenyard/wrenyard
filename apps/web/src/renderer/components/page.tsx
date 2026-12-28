import { useCallback, type ComponentProps } from 'react';
import { createPortal } from 'react-dom';
import { cn } from 'cn';
import { useShellLayout } from '../lib/layout';
import { registerColumnHeaderSlot, useColumnPage, useColumnHeaderSlot } from '../lib/column-header';

/** Full-height page frame that stacks a header above scrollable content. */
export function Page({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('flex h-full min-h-0 flex-col', className)} {...props} />;
}

export function PageHeader({ className, tools, children, ...props }: ComponentProps<'header'> & { tools?: boolean }) {
  const compact = useShellLayout() === 'compact';
  const page = useColumnPage();
  const title = useColumnHeaderSlot(page, 'title');
  const registerSubtitle = useCallback((el: HTMLDivElement | null) => {
    if (page && tools) registerColumnHeaderSlot(page, 'subtitle', el);
  }, [page, tools]);
  const subtitle = tools && <div ref={registerSubtitle} data-column-subtitle="" className="shrink-0 empty:hidden" />;
  const header = <header className={cn('flex min-w-0 items-center gap-2', !tools && 'flex-1', className)} {...props}>{children}{subtitle}</header>;
  const registerTools = useCallback((el: HTMLDivElement | null) => {
    if (page && tools) registerColumnHeaderSlot(page, 'actions', el);
  }, [page, tools]);
  const actions = tools && <div ref={registerTools} data-column-tools="" className="min-w-0 flex-1 empty:hidden" />;
  if (compact) return <>
    {title && createPortal(header, title)}
    {tools && <div className="shrink-0 border-b pl-1.5 pr-4">{actions}</div>}
  </>;
  return <div data-column-header="" className="@container/column-header flex h-11 shrink-0 items-center gap-3 border-b border-border px-3">
    {header}{actions}
  </div>;
}

export function ColumnSubtitle({ children }: ComponentProps<'div'>) {
  const slot = useColumnHeaderSlot(useColumnPage(), 'subtitle');
  return slot && createPortal(children, slot);
}

export function ColumnActions({ children }: ComponentProps<'div'>) {
  const slot = useColumnHeaderSlot(useColumnPage(), 'actions');
  return slot && createPortal(children, slot);
}

export function PageTitle({ className, ...props }: ComponentProps<'h1'>) {
  return <h1 className={cn('flex min-w-0 items-center gap-2 truncate text-base font-medium', className)} {...props} />;
}

export function PageDescription({ className, ...props }: ComponentProps<'p'>) {
  return <p className={cn('text-muted-foreground', className)} {...props} />;
}

export function PageActions({ className, ...props }: ComponentProps<'div'>) {
  return <div className={cn('ml-auto flex shrink-0 items-center gap-2', className)} {...props} />;
}

export interface PageContentProps extends ComponentProps<'div'> {
  /**
   * Keeps children as flex items that fill the available height instead of
   * scrolling (split layouts such as the tasks page).
   */
  fill?: boolean;
  /** Places page content directly against the canvas edges. */
  flush?: boolean;
}

/**
 * Scrollable page body and container-query root for page-local layouts. The
 * default variant wraps the children in a plain block so cards grow to their
 * content height and the outer element scrolls; `fill` keeps the flex column
 * for pages whose children must fill the height.
 */
export function PageContent({ className, fill = false, flush = false, children, ...props }: PageContentProps) {
  if (fill) {
    return (
      <div
        className={cn('@container/main flex min-h-0 flex-1 flex-col gap-4 overflow-hidden p-4', className)}
        {...props}
      >
        {children}
      </div>
    );
  }
  return (
    <div className={cn('@container/main min-h-0 flex-1 overflow-auto', className)} data-page-scroller="" {...props}>
      {flush ? children : <div className="flex flex-col gap-4 p-4">{children}</div>}
    </div>
  );
}
