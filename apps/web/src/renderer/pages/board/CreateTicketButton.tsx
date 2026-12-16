import { createContext, useContext, useEffect, useId, useRef, useState, type FormEvent, type ReactNode, type RefObject } from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { Plus, X } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { canPlanTicket, defaultTicketStatus, deliveryTargetLabel, TICKET_TYPES, type TicketE2EInput, type TicketType } from '@wrenyard/protocol/common';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '../../components/ui/dialog';
import { NativeSelect } from '../../components/ui/native-select';
import { CREATE_TICKET } from '../../lib/commands';
import { requestFailure } from '../../lib/offline-owner';
import { projectCatalogQuery } from '../../lib/queries';
import { openSidePanel } from '../../lib/side-panel';
import { useShellLayout } from '../../lib/layout';
import { transport } from '../../lib/node-transport';
import { listen } from '../../lib/window-events';
import { ticketField } from './TicketFilters';
import { columnLabels, ticketTypeLabels } from './model';
import { TicketFilePicker, uploadTicketFiles, useTicketFiles } from '../tickets/TicketFilePicker';

type CreateDefaults = { defaultType: TicketType; project?: string | null; projects: readonly string[] };
type Scope = { api: WorkspaceBridge; generation: number };
type Props = Scope & CreateDefaults & { labeled?: boolean };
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

export function CreateTicketButton({ api, generation, defaultType, project, projects, labeled }: Props) {
  const compact = useShellLayout() === 'compact';
  const handle = useContext(CreateTicketHandle);
  const defaults = { defaultType, project, projects };
  const trigger = compact
    ? <DialogTrigger handle={handle ?? undefined} payload={defaults}
      render={<Button variant="ghost" size="sm" className="min-h-11 shrink-0 border-0" />}><Plus aria-hidden="true" />新建单据</DialogTrigger>
    : labeled
      ? <DialogTrigger handle={handle ?? undefined} payload={defaults}
        render={<Button variant="outline" size="sm" className="shrink-0" />}>新建单据</DialogTrigger>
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
      <DialogContent showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader><DialogTitle>新建单据</DialogTitle></DialogHeader>
        {open && <CreateTicketForm api={api} generation={generation} {...payload ?? taskDefaults}
          submitting={submitting} onClose={() => setOpen(false)} />}
      </DialogContent>
    </>}
  </Dialog>;
}

function CreateTicketForm({ api, generation, defaultType, project, projects, submitting, onClose }: Scope & CreateDefaults & {
  submitting: RefObject<boolean>; onClose: () => void;
}) {
  const cache = useQueryClient();
  const projectList = useId();
  const [type, setType] = useState(defaultType);
  const status = defaultTicketStatus(type);
  const [projectInput, setProjectInput] = useState(project ?? '');
  const [e2e, setE2e] = useState<TicketE2EInput[]>([]);
  const projectId = projectInput.trim();
  const executionTicket = !canPlanTicket(type);
  const projectQuery = useQuery({ queryKey: ['workspace', generation, 'delivery-projects'], queryFn: () => api.project.deliverySettings() });
  const branch = projectQuery.data?.find(entry => entry.name === projectId)?.defaultBranch;
  const loadingTarget = executionTicket && Boolean(projectId) && projectQuery.isPending;
  const catalog = useQuery(projectCatalogQuery(api.project, generation));
  const projectOptions = new Set([...projects, ...catalog.data?.map(entry => entry.name) ?? []]);
  const descriptionRef = useRef<HTMLTextAreaElement>(null);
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
      void cache.invalidateQueries({ queryKey: ['workspace', generation, 'tickets'] });
      void cache.invalidateQueries({ queryKey: ['workspace', generation, 'intent-tree'] });
    },
    onSettled: () => { submitting.current = false; },
  });
  const selection = useTicketFiles(create.isPending);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const value = (name: string) => String(fields.get(name) ?? '').trim();
    const title = value('title');
    if (!title || submitting.current || loadingTarget) return;
    submitting.current = true;
    create.mutate({ files: selection.files, input: {
      type, status, title, description: value('description'), project: projectId || null, parent: value('parent') || undefined,
      ...(executionTicket && branch && { deliver_to: branch }), e2e: executionTicket ? e2e.filter(item => item.title.trim()) : undefined,
    } });
  }
  return <form className="space-y-3" onSubmit={submit} {...selection.inputEvents}>
    <fieldset disabled={create.isPending} className="space-y-3 [&_label]:grid [&_label]:gap-1">
      <label>标题<input name="title" required className={ticketField} /></label>
      <div className="grid grid-cols-2 gap-3">
        <label>类型<NativeSelect value={type} className={ticketField} onChange={event => {
          const next = event.target.value as TicketType;
          if (canPlanTicket(next)) setE2e([]);
          setType(next);
        }}>
          {TICKET_TYPES.map(value => <option key={value} value={value}>{ticketTypeLabels[value]}</option>)}
        </NativeSelect></label>
        <label>初始状态<NativeSelect value={status} className={ticketField} disabled>
          <option value={status}>{columnLabels[status]}</option>
        </NativeSelect></label>
      </div>
      <label>项目<input name="project" className={ticketField} value={projectInput} list={projectList} placeholder="填写项目 ID（选填）"
        onChange={event => setProjectInput(event.target.value)} /></label>
      <datalist id={projectList}>{Array.from(projectOptions, id => <option key={id} value={id} />)}</datalist>
      {executionTicket && <div className="text-muted-foreground">交付到 · {branch
        ? <span className="font-mono" aria-label="交付到">{branch}</span>
        : loadingTarget ? '正在读取…' : projectId ? '项目默认分支' : deliveryTargetLabel(null)}</div>}
      {type !== 'epic' && <label>上级单据<input name="parent" required={type === 'subtask'} className={ticketField} /></label>}
      {executionTicket && <fieldset className="space-y-2">
        <legend className="mb-2 text-sm font-medium">E2E 验收</legend>
        {e2e.map((item, index) => <div key={index} className="space-y-2 rounded-lg border border-border/60 p-3">
          <div className="flex items-start gap-2">
            <label className="min-w-0 flex-1 grid gap-1">验收标题<input name="e2e-title" required maxLength={40} value={item.title} className={ticketField}
              onChange={event => setE2e(current => current.map((entry, i) => i === index ? { ...entry, title: event.target.value } : entry))} /></label>
            <button type="button" aria-label={`移除验收 ${index + 1}`} className="mt-6 text-muted-foreground hover:text-destructive" disabled={create.isPending}
              onClick={() => setE2e(current => current.filter((_, i) => i !== index))}><X size={16} /></button>
          </div>
          <label className="grid gap-1">画面描述（选填）<textarea name="e2e-description" maxLength={200} rows={2} value={item.description ?? ''} className={`${ticketField} h-auto py-1.5`}
            onChange={event => setE2e(current => current.map((entry, i) => i === index ? { ...entry, description: event.target.value } : entry))} /></label>
        </div>)}
        <Button type="button" variant="outline" size="sm" disabled={create.isPending} onClick={() => setE2e(current => [...current, { title: '' }])}>
          <Plus /> 添加 E2E 条目
        </Button>
      </fieldset>}
      <label>描述<textarea ref={descriptionRef} name="description" rows={3} className={`${ticketField} h-auto py-1.5${selection.over ? ' ring-2 ring-primary' : ''}`} /></label>
      <TicketFilePicker selection={selection} disabled={create.isPending} insert={markdown => {
        const field = descriptionRef.current;
        if (!field || create.isPending) return;
        field.setRangeText(markdown, field.selectionStart, field.selectionEnd, 'end');
        field.focus();
      }} />
    </fieldset>
    {create.error && <p role="alert" className="text-destructive">{requestFailure(create.error, '创建失败：')}</p>}
    <DialogFooter>
      <Button type="button" variant="outline" disabled={create.isPending} onClick={onClose}>取消</Button>
      <Button type="submit" disabled={create.isPending || loadingTarget}>{create.isPending ? '创建中…' : '创建'}</Button>
    </DialogFooter>
  </form>;
}
