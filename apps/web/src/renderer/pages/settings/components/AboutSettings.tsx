import { Copy } from 'lucide-react';
import { Button } from '@/renderer/components/ui/button';
import { Skeleton } from '@/renderer/components/ui/skeleton';
import { copyText } from '@/renderer/lib/desktop';
import {
  ABOUT_DIAGNOSTIC_COPY_LABEL,
  ABOUT_WRENYARD_LABEL,
  DAEMON_STATE_LABEL,
} from '../model/describe.js';
import { useDaemonQuery, useSettingsQuery } from '../queries.js';

function CopyRow({ value, label }: { value: string; label: string }) {
  return (
    <div className="flex items-center gap-2">
      <span className="font-mono text-sm tabular-nums text-muted-foreground">{value}</span>
      <Button variant="ghost" size="icon-xs" aria-label={label} onClick={() => { void copyText(value); }}>
        <Copy />
      </Button>
    </div>
  );
}

export function AboutWrenyardVersionControl() {
  const settings = useSettingsQuery();
  const about = settings.data?.about;
  if (about === undefined) return <Skeleton className="h-5 w-24" />;
  return <CopyRow value={about.wrenyardVersion} label={`复制 ${ABOUT_WRENYARD_LABEL}`} />;
}

/** Copies a one-paragraph diagnostic summary for bug reports. */
export function AboutDiagnosticsControl() {
  const settings = useSettingsQuery();
  const daemon = useDaemonQuery();
  const about = settings.data?.about;
  const mode = daemon.data?.mode ?? 'unknown';
  const state = daemon.data?.state;
  const diagnostic = [
    `Wrenyard ${about?.wrenyardVersion ?? 'unknown'}`,
    `平台 ${navigator.platform}`,
    `Daemon ${state === undefined ? 'unknown' : DAEMON_STATE_LABEL[state]}（${mode}）`,
  ].join('\n');
  return (
    <Button variant="outline" onClick={() => { void copyText(diagnostic); }}>
      <Copy />
      {ABOUT_DIAGNOSTIC_COPY_LABEL}
    </Button>
  );
}
