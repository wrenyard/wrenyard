import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/renderer/components/ui/dialog';
import type { SettingsModalTarget } from '@/renderer/lib/settings-modal';
import { PAGE_DESCRIPTION, PAGE_TITLE } from './model/describe.js';
import { SettingsPage } from './SettingsPage.js';

export interface SettingsDialogProps {
  open: boolean;
  target?: SettingsModalTarget;
  requestToken: number;
  onClose: () => void;
}

export function SettingsDialog({ open, target, requestToken, onClose }: SettingsDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent
        data-settings-dialog=""
        showCloseButton={false}
        className="flex h-[82vh] max-h-[min(760px,calc(100dvh-2rem))] w-[80vw] max-w-[min(960px,calc(100vw-2rem))] sm:max-w-[min(960px,calc(100vw-2rem))] flex-row gap-0 overflow-hidden bg-surface-canvas p-0"
      >
        <DialogHeader className="sr-only">
          <DialogTitle>{PAGE_TITLE}</DialogTitle>
          <DialogDescription>{PAGE_DESCRIPTION}</DialogDescription>
        </DialogHeader>
        {open && (
          <SettingsPage
            presentation="dialog"
            target={target}
            requestToken={requestToken}
            onClose={onClose}
          />
        )}
      </DialogContent>
    </Dialog>
  );
}
