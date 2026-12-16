import { LayoutProvider, useShellLayout } from '../lib/layout';
import { QueryClientProvider } from '@tanstack/react-query';
import { LucideProvider } from 'lucide-react';
import { TooltipProvider } from '@/renderer/components/ui/tooltip';
import { ConfirmHost } from '@/renderer/components/confirm-host';
import { LightboxHost } from '@/renderer/components/lightbox';
import { Toaster } from '@/renderer/components/ui/sonner';
import { AppShell } from '@/renderer/app/AppShell';
import { queryClient } from '@/renderer/app/query-client';
// Boot the command table and the notification facade (module-load side effects:
// main-process command delivery and the notification-history toast consumer).
import '@/renderer/app/commands';

/** Renderer root: data client, tooltip host, shell frame, confirm, lightbox and toast hosts. */
export function App() {
  return <LucideProvider strokeWidth={1.5} size={14}>
    <LayoutProvider><AppContent /></LayoutProvider>
  </LucideProvider>;
}
function AppContent() {
  const compact = useShellLayout() === 'compact';
  const offset = compact ? 'calc(var(--safe-top) + 52px)' : undefined;
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <AppShell />
        <ConfirmHost />
        <LightboxHost />
        <Toaster position={compact ? 'top-center' : 'bottom-right'} offset={offset} mobileOffset={offset} visibleToasts={3} />
      </TooltipProvider>
    </QueryClientProvider>
  );
}
