import { X } from 'lucide-react';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import type { BotActivity } from '@wrenyard/protocol/common';
import { StatusDot } from '../../components/status-label';
import { DEVICE_OFFLINE_NOTICE, requestFailure } from '../../lib/offline-owner';
import { ComposerPicker, ComposerShell } from '../channels/ComposerShell';
import { ticketFileAccept, useTicketFiles } from './TicketFilePicker';

/** The ticket thread composer: the channel composer shell with every ticket attachment type and no mentions. */
export function TicketThreadComposer({ send, activity, botStage, disabled = false, initialDraft = '', onDraft }: {
  activity?: BotActivity;
  botStage?: boolean;
  send: (message: string, files: File[]) => Promise<void>;
  initialDraft?: string;
  onDraft?: (draft: string) => void;
  /** Set while the device of the ticket is offline: a message would wait for it. */
  disabled?: boolean;
}) {
  const [draft, setLocalDraft] = useState(initialDraft);
  const setDraft = (next: string) => { setLocalDraft(next); onDraft?.(next); };
  const action = useMutation({ mutationFn: ({ message, files }: { message: string; files: File[] }) => send(message, files),
    retry: false, onSuccess: () => { setDraft(''); selection.clear(); } });
  const selection = useTicketFiles(action.isPending || disabled);
  const images = selection.files.every(file => file.type.startsWith('image/'));
  const canSend = !disabled && !action.isPending && (!!draft.trim() || !!selection.files.length);
  const placeholder = disabled ? DEVICE_OFFLINE_NOTICE : '给单据助手发消息…';
  const replying = !!activity || action.isPending;
  const showStatus = !disabled && activity?.status !== 'failed' && (replying || botStage);
  const composer = <ComposerShell form={selection.inputEvents} label="发送给单据助手" placeholder={placeholder} text={draft}
    ready={canSend} sending={action.isPending} over={selection.over} disabled={disabled}
    field={{ value: draft, placeholder, title: disabled ? DEVICE_OFFLINE_NOTICE : undefined, onChange: event => setDraft(event.target.value) }}
    onSubmit={() => { if (canSend) action.mutate({ message: draft.trim(), files: selection.files }); }}
    tray={selection.files.length > 0 && <ul aria-label={images ? '待上传图片' : '待上传附件'} className="flex flex-wrap gap-1.5 px-3 pt-3 text-xs">
      {selection.files.map((file, index) => <li key={`${index}-${file.name}`} className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-surface-canvas px-2 py-1">
        <span className="truncate" title={file.name}>{file.name}</span>
        <button type="button" disabled={action.isPending} aria-label={`移除 ${file.name}`} className="shrink-0 hover:text-destructive"
          onClick={() => selection.remove(index)}><X size={14} /></button>
      </li>)}
    </ul>}
    picker={<ComposerPicker label="附件" title="添加附件" accept={ticketFileAccept}
      disabled={action.isPending || disabled} onChange={files => { selection.add(files); }} />}
    error={selection.error || (action.isError ? requestFailure(action.error, '发送失败：') : '')} />;
  return <>
    {showStatus && <div role="status" aria-live="polite" data-bot-activity="ticket-bot"
      className="mb-1.5 flex items-center gap-2 px-3 text-xs text-muted-foreground">
      <StatusDot tone="running" />
      <span className="truncate">{replying ? '单据助手正在回复…' : '单据助手正在思考…'}</span>
    </div>}
    {composer}
  </>;
}
