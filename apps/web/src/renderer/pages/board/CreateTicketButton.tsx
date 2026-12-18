import { createContext, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { Plus } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TICKET_TYPES, type TicketType } from '@wrenyard/protocol/common';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '../../components/ui/dialog';
import { NativeSelect } from '../../components/ui/native-select';
import { Textarea } from '../../components/ui/textarea';
import { CREATE_TICKET } from '../../lib/commands';
import { requestFailure } from '../../lib/offline-owner';
import { projectCatalogQuery } from '../../lib/queries';
import { openSidePanel } from '../../lib/side-panel';
import { useTicketSummaries } from '../../lib/ticket-queries';
import { useShellLayout } from '../../lib/layout';
import { transport } from '../../lib/node-transport';
import { listen } from '../../lib/window-events';
import { ticketField } from './TicketFilters';
import { ticketTypeLabels } from './model';
import { TicketFilePicker, uploadTicketFiles, useTicketFiles } from '../tickets/TicketFilePicker';

type CreateDefaults = { defaultType: TicketType; projects: readonly string[]; parent?: string; defaultProject?: string };
type Scope = { api: WorkspaceBridge; generation: number };
type Props = Scope & CreateDefaults & { label?: string };
const taskDefaults: CreateDefaults = { defaultType: 'task', projects: [] };
const CreateTicketHandle = createContext<DialogPrimitive.Handle<CreateDefaults> | null>(null);

export function CreateTicketHost({ api, generation, children }: Scope & { children: ReactNode }) {
  const [handle] = useState(() => DialogPrimitive.createHandle<CreateDefaults>());
  useEffect(() => listen(CREATE_TICKET, () => {
    if (!handle.isOpen) handle.openWithPayload(taskDefaults);
  }), [handle]);
  return <CreateTicketHandle.Provider value={handle}>
    {children}
    <CreateTicketDialog key={generation} api={api} generation={generation} handle={handle} />
  </CreateTicketHandle.Provider>;
}

export function CreateTicketButton({ api, generation, defaultType, projects, parent, defaultProject, label }: Props) {
  const compact = useShellLayout() === 'compact';
  const handle = useContext(CreateTicketHandle);
  const defaults = { defaultType, projects, parent, defaultProject };
  const trigger = compact && !label
    ? <DialogTrigger handle={handle ?? undefined} payload={defaults}
      render={<Button size="icon" aria-label="新建单据"
        className="fixed right-[calc(1rem+var(--safe-right))] bottom-[calc(var(--mobile-tabbar-height)+var(--safe-bottom)+1rem)] z-30 size-13 rounded-full shadow-lg transition-transform hover:bg-primary/90 active:scale-95" />}>
      <Plus className="size-6" aria-hidden="true" />
    </DialogTrigger>
    : label
      ? <DialogTrigger handle={handle ?? undefined} payload={defaults}
        render={<Button variant="outline" size="sm" className="shrink-0" />}>{label}</DialogTrigger>
      : <DialogTrigger handle={handle ?? undefined} payload={defaults}
        render={<Button variant="ghost" size="icon-sm" className="border-0 text-muted-foreground" aria-label="新建单据" title="新建单据" />}><Plus /></DialogTrigger>;
  return handle ? trigger : <CreateTicketDialog api={api} generation={generation} trigger={trigger} />;
}

function CreateTicketDialog({ api, generation, handle, trigger }: Scope & { handle?: DialogPrimitive.Handle<CreateDefaults>; trigger?: ReactNode }) {
  const [open, setOpen] = useState(false);
  const submitting = useRef(false);
  return <Dialog<CreateDefaults> handle={handle} open={open} onOpenChange={(next, event) => {
    if (submitting.current) event.cancel();
    else setOpen(next);
  }}>
    {({ payload }) => <>
      {trigger}
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] gap-4 overflow-y-auto p-4">
        <DialogHeader><DialogTitle>新建单据</DialogTitle></DialogHeader>
        {open && <CreateTicketForm api={api} generation={generation} {...payload ?? taskDefaults}
          submitting={submitting} onClose={() => setOpen(false)} />}
      </DialogContent>
    </>}
  </Dialog>;
}

function CreateTicketForm({ api, generation, defaultType, projects, parent, defaultProject, submitting, onClose }: Scope & CreateDefaults & {
  submitting: RefObject<boolean>; onClose: () => void;
}) {
  const cache = useQueryClient();
  const projectList = useId();
  const parentList = useId();
  const [type, setType] = useState(defaultType);
  const [words, setWords] = useState('');
  const [parentInput, setParentInput] = useState('');
  const parentKey = type === 'epic' ? undefined : parent ?? (type === 'subtask' ? parentInput.trim() : undefined);
  const parents = useTicketSummaries(api.ticket, generation, {}, type === 'subtask' && !parent);
  const catalog = useQuery(projectCatalogQuery(api.project, generation));
  const projectOptions = new Set([...projects, ...catalog.data?.map(entry => entry.name) ?? []]);
  const create = useMutation({
    mutationFn: async ({ input, files }: { input: Parameters<typeof api.ticket.create>[0]; files: File[] }) => {
      transport.checkWorkspace(generation);
      const uploads = await uploadTicketFiles(api.ticket, files);
      transport.checkWorkspace(generation);
      return api.ticket.create({ ...input, uploads });
    },
    retry: false,
    onSuccess: ticket => {
      onClose();
      const current = transport.workspaceGeneration();
      if (current && current !== generation) return;
      openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation });
      void cache.invalidateQueries({ queryKey: ['workspace', generation, 'ticket-summaries'] });
      void cache.invalidateQueries({ queryKey: ['workspace', generation, 'intent-tree'] });
    },
    onSettled: () => { submitting.current = false; },
  });
  const selection = useTicketFiles(create.isPending);
  const ready = !!words.trim() && (type !== 'subtask' || !!parentKey);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || submitting.current) return;
    const projectId = String(new FormData(event.currentTarget).get('project') ?? '').trim();
    submitting.current = true;
    create.mutate({ files: selection.files, input: {
      type, human_input: words, project: projectId || null, ...(parentKey && { parent: parentKey }),
    } });
  }
  return <form className="min-w-0 space-y-3" onSubmit={submit} {...selection.inputEvents}>
    <fieldset disabled={create.isPending} className="min-w-0 space-y-3">
      <Textarea autoFocus required name="human_input" aria-label="原话" rows={2} placeholder="说一句你想做的事或发现的问题…"
        className={`min-h-[calc(2lh+1rem+2px)] max-h-[calc(4lh+1rem+2px)] leading-6${selection.over ? ' ring-2 ring-primary' : ''}`}
        value={words} onChange={event => setWords(event.target.value)} onKeyDown={event => {
          if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />
      <div className="flex flex-wrap items-center gap-2">
        <input name="project" aria-label="项目" defaultValue={defaultProject} className={`${ticketField} flex-1 basis-28`} list={projectList} placeholder="项目（选填）" />
        <datalist id={projectList}>{Array.from(projectOptions, id => <option key={id} value={id} />)}</datalist>
        <NativeSelect aria-label="类型" value={type} className={ticketField} onChange={event => setType(event.target.value as TicketType)}>
          {TICKET_TYPES.map(value => <option key={value} value={value}>{ticketTypeLabels[value]}</option>)}
        </NativeSelect>
        {type === 'subtask' && !parent ? <>
          <input required name="parent" aria-label="父单" placeholder="父单号" className={`${ticketField} w-28 rounded-full`} list={parentList}
            value={parentInput} onChange={event => setParentInput(event.target.value)} />
          <datalist id={parentList}>{parents.data?.map(row => row.type !== 'subtask' && <option key={row.key} value={row.key}>{row.title}</option>)}</datalist>
        </> : parentKey && <span className="rounded-full bg-surface-container px-2 py-1 text-xs">父单 {parentKey}</span>}
        <TicketFilePicker selection={selection} disabled={create.isPending} />
      </div>
    </fieldset>
    {create.error && <p role="alert" className="text-destructive">{requestFailure(create.error, '创建失败：')}</p>}
    <DialogFooter className="flex-row items-center">
      <p className="mr-auto text-xs text-muted-foreground">{type === 'story' ? '频道 Bot 将提交补全提案，待你确认' : type === 'epic' ? '提交后可手动编辑标题与细节' : '提交后由频道 Bot 自动补全标题与细节'}</p>
      <Button type="button" size="sm" variant="ghost" disabled={create.isPending} onClick={onClose}>取消</Button>
      <Button type="submit" size="sm" disabled={create.isPending || !ready}>{create.isPending ? '创建中…' : '提交'}</Button>
    </DialogFooter>
  </form>;
}
