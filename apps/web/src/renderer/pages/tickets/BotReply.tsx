import { useState, type ChangeEvent } from 'react';
import { useMutation } from '@tanstack/react-query';
import { useShellLayout } from '../../lib/layout';
import { DEVICE_OFFLINE_NOTICE, requestFailure, type OfflineOwner } from '../../lib/offline-owner';

/** Sends a free-text answer to the project bot that raised the item. */
export function BotReply({ send, refresh, singleLine = false, offline }: {
  send: (text: string) => Promise<unknown>; refresh?: () => Promise<unknown>; singleLine?: boolean;
  /** The offline device that would read the reply; the form waits for it. */
  offline?: OfflineOwner;
}) {
  const compact = useShellLayout() === 'compact';
  const [text, setText] = useState('');
  const [sent, setSent] = useState(false);
  const reply = useMutation({
    mutationFn: async (body: string) => { await send(body); },
    onSuccess: async () => { setText(''); setSent(true); await refresh?.(); }, retry: false,
  });
  const body = text.trim();
  const waiting = !!offline;
  const placeholder = waiting ? DEVICE_OFFLINE_NOTICE : singleLine ? '回复项目 Bot…' : '直接回复项目 Bot：补充意见、追问或新的取舍';
  const input = {
    'aria-label': '回复内容', value: text, disabled: waiting,
    onChange: (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setText(event.target.value); setSent(false);
    },
  };
  const submit = <button type="submit" disabled={!body || reply.isPending || waiting} title={waiting ? DEVICE_OFFLINE_NOTICE : undefined}
    className={`shrink-0 rounded-lg bg-surface-container px-3 py-2 font-medium hover:bg-surface-container-high disabled:opacity-60 ${singleLine && compact ? 'min-h-11' : ''}`}>
    {reply.isPending ? '发送中…' : singleLine ? '发送' : '发给项目 Bot'}</button>;
  const receipt = sent && <span role="status" className="block text-xs text-muted-foreground">{singleLine ? '已发送' : '已发送，项目 Bot 会在频道里继续处理。'}</span>;
  return <form aria-label="回复项目 Bot" className="min-w-0 space-y-2" onSubmit={event => {
    event.preventDefault();
    if (body && !reply.isPending) reply.mutate(body);
  }}>
    {singleLine ? <>
      <div className="flex min-w-0 gap-2">
        <input {...input} type="text" placeholder={placeholder} maxLength={4000}
          className="min-w-0 flex-1 rounded-lg bg-surface-container px-3 py-2 focus:bg-surface-container-high disabled:opacity-60" />
        {submit}
      </div>
      {receipt}
    </> : <>
      <textarea {...input} rows={2} placeholder={placeholder}
        className="w-full resize-y rounded-lg bg-surface-container px-3 py-2 focus:bg-surface-container-high disabled:opacity-60" />
      <div className="flex flex-wrap items-center gap-2">{submit}{receipt}</div>
    </>}
    {reply.error && <p role="alert" data-surface="inset" className="wrap-anywhere rounded-lg bg-surface-container-low px-3 py-1.5 text-destructive">{requestFailure(reply.error, '发送失败：')}</p>}
  </form>;
}
