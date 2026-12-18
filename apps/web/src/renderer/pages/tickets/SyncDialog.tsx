import { useId, useRef, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { FileText, RefreshCw, X } from 'lucide-react';
import type { WorkspaceDocEntry } from '@wrenyard/protocol/workspace';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogTitle } from '../../components/ui/dialog';
import { Textarea } from '../../components/ui/textarea';
import { transport } from '../../lib/node-transport';
import { IntentIconButton } from './IntentControls';
import { TicketFilePicker, uploadTicketFiles, useTicketFiles } from './TicketFilePicker';

type Target = Pick<WorkspaceResult<'ticket.get'>, 'key' | 'title' | 'project'>;
type Draft = { key: string; instruction: string; doc_ids: string[]; files: File[] };

function syncErrorSummary(error: Error): string {
  const line = error.message.trim().split(/[\r\n\u2028\u2029]/, 1)[0].trim();
  if (!line || error instanceof SyntaxError || /<[!?]|<\/?[a-z][\w:-]*[\s/>]/i.test(line)
    || /^(?:at\s|Traceback\b|Daemon HTTP \d{3}$)/.test(line)) {
    return '请稍后重试。';
  }
  return line.replace(/^(.{95}).{2,}$/u, '$1…');
}

export function useSyncDialog(api: WorkspaceBridge, generation: number) {
  const cache = useQueryClient();
  const [target, setTarget] = useState<Target>();
  const [notice, setNotice] = useState('');
  const submitting = useRef(false);
  const mutation = useMutation({
    retry: false,
    mutationFn: async ({ key, instruction, doc_ids, files }: Draft) => {
      transport.checkWorkspace(generation);
      const uploads = await uploadTicketFiles(api.ticket, files);
      transport.checkWorkspace(generation);
      return api.ticket.startSync({ key, ...(instruction && { instruction }), ...(doc_ids.length && { doc_ids }), ...(uploads && { uploads }) });
    },
    onSuccess: async (result, { key }) => {
      setTarget(undefined);
      setNotice(`规划员已开始同步 ${key}（会话 ${result.sessionId}）`);
      await Promise.all([['intent-tree'], ['tickets'], ['ticket', key]].map(suffix =>
        cache.invalidateQueries({ queryKey: ['workspace', generation, ...suffix] })));
    },
    onSettled: () => { submitting.current = false; },
    onError: (_, draft) => {
      // Keep a populated draft available for correction or retry.
      if (!draft.instruction && !draft.doc_ids.length && !draft.files.length) setTarget(undefined);
    },
  });
  const running = mutation.error?.message.includes('规划员正在同步') || mutation.error?.message.includes('sync_running');
  const error = mutation.error && syncErrorSummary(mutation.error);
  const feedback = running ? <p role="status" className="px-4 py-3 text-sm">规划员正在同步</p> : error &&
    <p role="alert" className="mx-4 my-2 h-8 w-fit max-w-[min(32rem,calc(100%-2rem))] truncate rounded-md border border-border bg-surface-container-low px-2.5 text-xs leading-7 text-foreground">
      同步失败：{error}
    </p>;
  return {
    open: (ticket: Target) => { mutation.reset(); setNotice(''); setTarget(ticket); },
    pending: mutation.isPending, key: mutation.variables?.key, notice, refused: !running && error,
    feedback: !target && feedback,
    dialog: target && <SyncDialog api={api} generation={generation} target={target} pending={mutation.isPending}
      error={error} submit={draft => {
        if (submitting.current) return;
        submitting.current = true;
        mutation.mutate(draft);
      }} close={() => setTarget(undefined)} />,
  };
}

export function DetailSyncButton({ api, generation, ticket }: { api: WorkspaceBridge; generation: number; ticket: WorkspaceResult<'ticket.get'> }) {
  const sync = useSyncDialog(api, generation);
  return <>
    <IntentIconButton label={`同步 ${ticket.key}`} description="同步" disabled={sync.pending} onClick={() => sync.open(ticket)}>
      <RefreshCw aria-hidden="true" className={sync.pending || ticket.syncState === 'syncing' ? 'animate-spin' : undefined} />
    </IntentIconButton>
    {sync.dialog}
    {sync.feedback && <div className="order-last basis-full">{sync.feedback}</div>}
  </>;
}

function matchesDocument(doc: WorkspaceDocEntry, query: string) {
  const text = `${doc.title} ${doc.name} ${doc.path}`.toLowerCase();
  let index = -1;
  for (const char of query.toLowerCase()) {
    index = text.indexOf(char, index + 1);
    if (index < 0) return false;
  }
  return true;
}

function SyncDialog({ api, generation, target, pending, error, submit, close }: {
  api: WorkspaceBridge; generation: number; target: Target; pending: boolean; error: string | null;
  submit: (draft: Draft) => void; close: () => void;
}) {
  const field = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const [instruction, setInstruction] = useState('');
  const [docs, setDocs] = useState<WorkspaceDocEntry[]>([]);
  const [caret, setCaret] = useState(0);
  const [active, setActive] = useState(0);
  const selection = useTicketFiles(pending);
  const mention = /(?<![\p{Script=Latin}\p{N}_-])@([\p{L}\p{M}\p{N}_.\/-]*)$/u.exec(instruction.slice(0, caret));
  const project = target.project;
  const catalog = useQuery({
    queryKey: ['workspace', generation, 'documents', project], enabled: !!mention && !!project,
    queryFn: () => api.workspace.doc.list({ project: project! }), retry: false, staleTime: 30_000,
  });
  const matches = mention ? (catalog.data?.documents ?? [])
    .filter(doc => !docs.some(item => item.name === doc.name) && matchesDocument(doc, mention[1]))
    .sort((a, b) => b.name.localeCompare(a.name)) : [];
  const index = Math.min(active, matches.length - 1);
  function choose(doc: WorkspaceDocEntry) {
    if (!mention) return;
    setDocs([...docs, doc]);
    setInstruction(instruction.slice(0, mention.index) + instruction.slice(caret));
    setCaret(0);
    field.current?.focus();
    requestAnimationFrame(() => field.current?.setSelectionRange(mention.index, mention.index));
  }
  return <Dialog open onOpenChange={(open, event) => {
    if (pending) event.cancel();
    else if (!open) close();
  }}>
    <DialogContent initialFocus={field} showCloseButton={false} {...selection.inputEvents}
      className={`max-h-[calc(100dvh-2rem)] gap-3 overflow-y-auto p-4 [@media(min-height:640px)]:overflow-visible ${selection.over ? 'ring-2 ring-primary' : ''}`}>
      <DialogTitle className="flex min-w-0 items-center gap-2 leading-5"><span className="shrink-0">同步</span><span className="shrink-0 font-mono text-xs text-muted-foreground">{target.key}</span>
        <span className="truncate text-sm font-normal">{target.title}</span>
      </DialogTitle>
      <form className="min-w-0 space-y-3" onSubmit={event => {
        event.preventDefault();
        if (!pending) submit({ key: target.key, instruction: instruction.trim(), doc_ids: docs.map(doc => doc.name), files: selection.files });
      }}>
        <Textarea ref={field} aria-label="同步指令" placeholder="补充本次同步指令，输入 @ 引用文档，留空则直接同步…" rows={3}
          className="min-h-24 max-h-48" value={instruction} disabled={pending} aria-autocomplete="list"
          aria-controls={mention ? listId : undefined} aria-activedescendant={index >= 0 ? `${listId}-${index}` : undefined}
          onChange={event => { setInstruction(event.currentTarget.value); setCaret(event.currentTarget.selectionStart); setActive(0); }}
          onSelect={event => setCaret(event.currentTarget.selectionStart)}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing || event.keyCode === 229) return;
            if (event.key === 'Enter' && (event.metaKey || event.ctrlKey)) {
              event.preventDefault();
              event.currentTarget.form?.requestSubmit();
            } else if (mention && event.key === 'Escape') {
              event.preventDefault();
              event.stopPropagation();
              setCaret(0);
            } else if (index >= 0 && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
              event.preventDefault();
              const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
              setActive(next);
              document.getElementById(`${listId}-${next}`)?.scrollIntoView({ block: 'nearest' });
            } else if (index >= 0 && (event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey) {
              event.preventDefault();
              choose(matches[index]);
            }
          }} />
        {mention && <div id={listId} role="listbox" aria-label="引用工作区文档"
          className="inset-x-0 top-full z-10 mt-1 max-h-44 overflow-y-auto rounded-lg border bg-popover p-1 text-xs shadow-(--shadow-popover) [@media(min-height:640px)]:absolute [@media(min-height:640px)]:max-h-[min(11rem,calc(50dvh-50%-1rem))]">
          {matches.map((doc, i) => <button type="button" role="option" tabIndex={-1} aria-selected={index === i} key={doc.path} id={`${listId}-${i}`}
            className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left hover:bg-surface-container aria-selected:bg-surface-container"
            onMouseDown={event => event.preventDefault()} onClick={() => choose(doc)} disabled={pending}>
            <span className="min-w-0 flex-1"><span className="block truncate">{doc.title}</span><span className="block truncate text-muted-foreground">{doc.path}</span></span>
          </button>)}
          {!matches.length && <p className="p-2 text-muted-foreground">{!project ? '此单据未关联项目，无法引用文档' : catalog.isPending ? '正在读取文档…' : catalog.isError ? '无法读取文档列表' : '没有匹配的文档'}</p>}
        </div>}
        {docs.length > 0 && <ul aria-label="已引用文档" className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto text-xs">
          {docs.map(doc => <li key={doc.name} className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-surface-container px-2 py-1">
            <FileText className="size-3.5 shrink-0" /><span className="truncate" title={doc.path}>{doc.title}</span>
            <button type="button" aria-label={`移除 ${doc.title}`} disabled={pending} className="shrink-0 hover:text-destructive" onClick={() => setDocs(docs.filter(item => item !== doc))}><X size={14} /></button>
          </li>)}
        </ul>}
        {error && <p role="alert" className="text-xs text-destructive">{error}</p>}
        <div className="flex items-start gap-2">
          <div className="max-h-28 min-w-0 flex-1 overflow-y-auto"><TicketFilePicker selection={selection} disabled={pending} compact inset /></div>
          <Button type="button" variant="ghost" size="sm" disabled={pending} onClick={close}>取消</Button>
          <Button type="submit" size="sm" disabled={pending}>{pending ? '正在提交…' : '开始同步'}</Button>
        </div>
      </form>
    </DialogContent>
  </Dialog>;
}
