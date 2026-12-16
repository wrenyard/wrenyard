import { useState } from 'react';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { Copy } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/renderer/components/ui/button';
import { Input } from '@/renderer/components/ui/input';
import { Skeleton } from '@/renderer/components/ui/skeleton';
import { StatusLabel } from '@/renderer/components/status-label';
import { copyText, shell } from '@/renderer/lib/desktop';
import {
  DAEMON_STATE_LABEL,
  RUNTIME_ENDPOINT_COPY_LABEL,
  SERVICE_CONNECTED_LABEL,
  SERVICE_UNRESPONSIVE_LABEL,
  SERVICE_UNAVAILABLE_LABEL,
} from '../model/describe.js';
import {
  daemonStateTone,
  isWorkspaceReadOnly,
  serviceDescription,
  serviceTone,
  workspaceNote,
  workspaceSwitchErrorMessage,
  WORKSPACE_SAVE_LABEL,
  WORKSPACE_SAVING_LABEL,
  WORKSPACE_SWITCHING_NOTE,
} from '../model/settings.js';
import { settingsQueryKey, useDaemonQuery, useSettingsQuery } from '../queries.js';
import type { SettingsSnapshot } from '@/shell-contract';

/** Local service connection state. */
export function ServiceControl() {
  const settings = useSettingsQuery();
  const service = settings.data?.service;
  if (settings.isPending || service === undefined) return <Skeleton className="h-5 w-28" />;
  return (
    <div className="flex min-w-0 flex-col gap-1 @md/field-group:items-end @md/field-group:text-right">
      <span className={cn('text-sm text-muted-foreground', service.status === 'connected' && 'font-mono tabular-nums')}>{serviceDescription(service)}</span>
      <div>
        <StatusLabel
          tone={serviceTone(service.status)}
          label={service.status === 'connected'
            ? SERVICE_CONNECTED_LABEL
            : service.status === 'unresponsive' ? SERVICE_UNRESPONSIVE_LABEL : SERVICE_UNAVAILABLE_LABEL}
        />
      </div>
    </div>
  );
}

export function DaemonControl() {
  const daemon = useDaemonQuery();
  if (!daemon.data) return <Skeleton className="h-5 w-52" />;
  return <StatusLabel tone={daemonStateTone(daemon.data.state)} label={DAEMON_STATE_LABEL[daemon.data.state]} />;
}

/**
 * Workspace binding: an editable path for a user-managed root. Saving applies the change through the daemon's idle-only
 * `workspace.switch` method — the daemon stays running — and a busy or invalid
 * switch shows the daemon's own reason instead of leaving a dead control. A root
 * pinned by WRENYARD_WORKSPACE stays read-only with its explanation.
 */
export function WorkspaceControl() {
  const queryClient = useQueryClient();
  const settings = useSettingsQuery();
  const workspace = settings.data?.service.workspace;
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState('');

  const mutation = useMutation({
    mutationFn: (nextPath: string) => shell.saveWorkspace(nextPath),
    onMutate: () => setError(''),
    onSuccess: (saved) => {
      setDraft(null);
      queryClient.setQueryData<SettingsSnapshot>(settingsQueryKey, (current) => (
        current === undefined
          ? current
          : { ...current, service: { ...current.service, workspace: saved } }
      ));
      if (saved.status !== 'configured') setError(`工作区仍未就绪：${workspaceNote(saved)}`);
    },
    onError: (cause) => setError(workspaceSwitchErrorMessage(cause)),
  });

  if (settings.isPending || workspace === undefined) return <Skeleton className="h-8 w-full max-w-80" />;

  const path = workspace.path ?? '';
  const readOnly = isWorkspaceReadOnly(workspace);
  const value = draft ?? path;
  const pending = mutation.isPending;
  const canSave = !readOnly && !pending && value.trim() !== '' && value.trim() !== path;

  const save = (): void => {
    if (!canSave) return;
    mutation.mutate(value.trim());
  };

  return (
    <div className="flex flex-col gap-1.5">
      <div className="flex items-center gap-2">
        <Input
          value={value}
          readOnly={readOnly}
          disabled={pending}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => { if (event.key === 'Enter') save(); }}
          spellCheck={false}
          placeholder="/path/to/wrenyard-workspace"
          aria-label="工作区路径"
          className="max-w-80"
        />
        {!readOnly && (
          <Button disabled={!canSave} onClick={save}>
            {pending ? WORKSPACE_SAVING_LABEL : WORKSPACE_SAVE_LABEL}
          </Button>
        )}
      </div>
      <p className="text-sm text-muted-foreground">{workspaceNote(workspace)}</p>
      {pending && <p className="text-sm text-muted-foreground">{WORKSPACE_SWITCHING_NOTE}</p>}
      {error !== '' && <p role="alert" className="text-sm text-destructive">{error}</p>}
    </div>
  );
}

/** Copyable Web service URL. */
export function EndpointControl() {
  const settings = useSettingsQuery();
  const service = settings.data?.service;
  if (settings.isPending || service === undefined) return <Skeleton className="h-5 w-40" />;
  return (
    <div className="flex min-w-0 items-center gap-2">
      <code className="select-text break-all text-sm">{service.endpoint}</code>
      <Button variant="outline" onClick={() => { void copyText(service.endpoint); }}>
        <Copy />
        {RUNTIME_ENDPOINT_COPY_LABEL}
      </Button>
    </div>
  );
}
