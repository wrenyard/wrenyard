import type { ReactNode } from 'react';
import { Sheet, SheetClose, SheetContent, SheetTitle } from '../../components/ui/sheet';

export const sheetAction = 'min-h-11 w-full rounded-lg bg-surface-container px-4 text-left font-medium active:bg-secondary-container';
export function ActionSheet({ title, open, onOpenChange, children }: {
  title: string; open: boolean; onOpenChange: (open: boolean) => void; children: ReactNode;
}) {
  return <Sheet open={open} onOpenChange={onOpenChange}>
    <SheetContent side="bottom" showCloseButton={false} className="max-h-[min(85dvh,var(--app-height,85dvh))] gap-2 overflow-y-auto rounded-b-none rounded-t-lg p-4 pb-[max(var(--safe-bottom),16px)] data-[side=bottom]:bottom-(--keyboard-inset)">
      <span aria-hidden="true" className="mx-auto h-1 w-10 rounded-full bg-muted-foreground/40" />
      <SheetTitle className="my-2">{title}</SheetTitle>{children}
      <SheetClose className="min-h-11 rounded-lg text-primary">取消</SheetClose>
    </SheetContent>
  </Sheet>;
}
