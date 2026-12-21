import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { Plus } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { TICKET_TYPES, type TicketType } from '@wrenyard/protocol/common';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from '../../components/ui/dialog';
import { NativeSelect } from '../../components/ui/native-select';
import { Textarea } from '../../components/ui/textarea';
import { requestFailure } from '../../lib/offline-owner';
import { projectCatalogQuery } from '../../lib/queries';
import { useShellPage } from '../../lib/desktop';
import { getSidePanelState, openSidePanel } from '../../lib/side-panel';
import { ticketDetailQuery, useTicketSummaries } from '../../lib/ticket-queries';
import { useShellLayout } from '../../lib/layout';
import { transport } from '../../lib/node-transport';
import { CREATE_TICKET, listen } from '../../lib/window-events';
import { canParent, parentOptions, readCreateRecents, rememberCreation, storyParents, ticketCreationContext, type CreateDefaults } from './create-context';
import { ticketField } from './TicketFilters';
import { ticketTypeLabels } from './model';
import { TicketFilePicker, uploadTicketFiles, useTicketFiles } from '../tickets/TicketFilePicker';

type Scope = { api: WorkspaceBridge; generation: number; workspaceScope?: string };
type Props = Scope & CreateDefaults & { label?: string };
const taskDefaults: CreateDefaults = { defaultType: 'task', projects: [] };
const CreateTicketHandle = createContext<DialogPrimitive.Handle<CreateDefaults> | null>(null);

export function CreateTicketHost({ api, generation, workspaceScope, children }: Scope & { children: ReactNode }) {
  const [handle] = useState(() => DialogPrimitive.createHandle<CreateDefaults>());
  useEffect(() => listen(CREATE_TICKET, () => {
    if (!handle.isOpen) handle.openWithPayload(taskDefaults);
  }), [handle]);
  return <CreateTicketHandle.Provider value={handle}>
    {children}
    <CreateTicketDialog key={generation} api={api} generation={generation} workspaceScope={workspaceScope} handle={handle} />
  </CreateTicketHandle.Provider>;
}

function CreateTicketTrigger({ api, generation, defaults, children }: Scope & { defaults: CreateDefaults; children: ReactElement }) {
  const handle = useContext(CreateTicketHandle);
  const trigger = <DialogTrigger handle={handle ?? undefined} payload={defaults} render={children} />;
  return handle ? trigger : <CreateTicketDialog api={api} generation={generation} trigger={trigger} />;
}

export function CreateTicketButton({ api, generation, label, ...defaults }: Props) {
  const compact = useShellLayout() === 'compact';
  return <CreateTicketTrigger api={api} generation={generation} defaults={defaults}>
    {label ? <Button variant="outline" size="sm" className="shrink-0">{label}</Button>
      : compact ? <Button size="icon" aria-label="新建单据"
        className="fixed right-[calc(1rem+var(--safe-right))] bottom-[calc(var(--mobile-tabbar-height)+var(--safe-bottom)+1rem)] z-30 size-13 rounded-full shadow-lg transition-transform hover:bg-primary/90 active:scale-95">
        <Plus className="size-6" aria-hidden="true" />
      </Button>
      : <Button variant="ghost" size="icon-sm" className="border-0 text-muted-foreground" aria-label="新建单据" title="新建单据"><Plus /></Button>}
  </CreateTicketTrigger>;
}

export function CreateTicketShortcut({ api, generation, project, parent }: Scope & {
  project: string | null; parent?: { key: string; type: TicketType };
}) {
  const label = parent ? `在 ${parent.key} 下新建子单` : `在 ${project || '无项目'} 下新建单据`;
  return <CreateTicketTrigger api={api} generation={generation} defaults={{
    defaultType: parent?.type === 'story' ? 'task' : 'story', parent: parent?.key, defaultProject: project ?? '', projects: [],
  }}>
    <Button variant="ghost" size="icon-sm" aria-label={label} title={parent ? '新建子单' : label}
      className="border-0 text-muted-foreground [@media(hover:none)]:size-11">
      <Plus aria-hidden="true" />
    </Button>
  </CreateTicketTrigger>;
}

function CreateTicketDialog({ api, generation, workspaceScope, handle, trigger }: Scope & { handle?: DialogPrimitive.Handle<CreateDefaults>; trigger?: ReactNode }) {
  const compact = useShellLayout() === 'compact';
  const [open, setOpen] = useState(false);
  const submitting = useRef(false);
  return <Dialog<CreateDefaults> handle={handle} open={open} onOpenChange={(next, event) => {
    if (submitting.current) event.cancel();
    else setOpen(next);
  }}>
    {({ payload }) => <>
      {trigger}
      <DialogContent showCloseButton={false} className={compact
        ? 'top-[calc(var(--vv-top,0px)+var(--safe-top,0px)+0.5rem)] max-h-[calc(var(--vv-height,100dvh)-var(--safe-top,0px)-1rem)] translate-y-0 grid-rows-[auto_minmax(0,1fr)] gap-3 p-3'
        : 'max-h-[calc(100dvh-2rem)] gap-4 overflow-y-auto p-4'}>
        <DialogHeader><DialogTitle>新建单据</DialogTitle></DialogHeader>
        {open && <CreateTicketForm api={api} generation={generation} workspaceScope={workspaceScope} defaults={payload ?? taskDefaults} compact={compact}
          submitting={submitting} onClose={() => setOpen(false)} />}
      </DialogContent>
    </>}
  </Dialog>;
}

function openTicketKey(generation: number) {
  const panel = getSidePanelState();
  if (panel.view !== 'ticket') return;
  if (panel.channelPanel) {
    const channel = panel.channelPanel;
    if (channel.generation === generation && channel.view === 'ticket') return channel.card.ticketKey;
  } else if (panel.generation === generation) return panel.ticketKey;
}

function CreateTicketForm({ api, generation, workspaceScope, defaults, compact, submitting, onClose }: Scope & {
  defaults: CreateDefaults; compact: boolean; submitting: RefObject<boolean>; onClose: () => void;
}) {
  const cache = useQueryClient();
  const projectList = useId();
  const parentList = useId();
  const workPage = useShellPage() === 'work';
  const [openKey] = useState(() => defaults.parent || defaults.defaultProject !== undefined ? undefined : openTicketKey(generation));
  const [recent] = useState(() => readCreateRecents(workspaceScope));
  const { data: tickets } = useTicketSummaries(api.ticket, generation, {});
  const { data: catalog } = useQuery(projectCatalogQuery(api.project, generation));
  const detail = useQuery({ ...ticketDetailQuery(api.ticket, generation, openKey ?? ''), enabled: !!openKey });
  const context = useMemo(() => {
    const opened = detail.data ?? tickets?.find(row => row.key === openKey);
    return ticketCreationContext(defaults, tickets ?? [], catalog?.map(entry => entry.name) ?? [], recent, opened, workPage);
  }, [defaults, tickets, catalog, recent, openKey, detail.data, workPage]);
  const [initial, setInitial] = useState<typeof context>();
  // A live queue update must not retarget a draft while the user is typing.
  if (!initial && tickets && catalog && (!openKey || !detail.isPending)) setInitial(context);
  const prefill = initial ?? context;
  const [chosenType, setType] = useState<TicketType>();
  const [chosenProject, setProject] = useState<string>();
  const [chosenParent, setParent] = useState<string>();
  const [words, setWords] = useState('');
  const [parentInput, setParentInput] = useState('');
  const type = chosenType ?? prefill.type;
  const project = chosenProject ?? prefill.defaultProject;
  const parentKey = type === 'epic' ? '' : chosenParent ?? prefill.parent ?? '';
  const { data: stories } = useQuery({ queryKey: ['workspace', generation, 'intent-tree', { includeArchived: false }],
    queryFn: () => api.ticket.tree({ includeArchived: false }), select: storyParents,
    enabled: !parentKey && type !== 'epic' && context.active.length > 0 });
  const parents = useMemo(() => parentKey || type === 'epic' ? [] : parentOptions(context, type, project.trim(), parentInput, stories),
    [context, type, project, parentKey, parentInput, stories]);
  function changeType(next: TicketType) {
    const parent = context.byKey.get(parentKey);
    if (next === 'epic' || (parent && !canParent(next, parent.type))) setParent('');
    setParentInput('');
    setType(next);
  }
  function changeParent(value: string, typing = false) {
    const row = context.byKey.get(value.trim().toUpperCase());
    // Keep a typed prefix editable when another ticket number starts with it.
    const prefix = typing && row && [...context.byKey.keys()].some(key => key !== row.key && key.startsWith(row.key));
    if (row && !prefix && canParent(type, row.type)) {
      setParent(row.key);
      setParentInput('');
      if (!project.trim() && row.project) setProject(row.project);
    } else {
      setParent('');
      setParentInput(value);
    }
  }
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
      rememberCreation(ticket, workspaceScope);
      openSidePanel({ view: 'ticket', ticketKey: ticket.key, generation });
      void cache.invalidateQueries({ queryKey: ['workspace', generation, 'ticket-summaries'] });
      void cache.invalidateQueries({ queryKey: ['workspace', generation, 'intent-tree'] });
    },
    onSettled: () => { submitting.current = false; },
  });
  const selection = useTicketFiles(create.isPending);
  const ready = !!words.trim() && !parentInput.trim() && (type !== 'subtask' || !!parentKey);
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || submitting.current) return;
    submitting.current = true;
    create.mutate({ files: selection.files, input: {
      type, human_input: words, project: project.trim() || null, ...(parentKey && { parent: parentKey }),
    } });
  }
  return <form className={compact ? 'grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto] gap-3' : 'min-w-0 space-y-3'} onSubmit={submit} {...selection.inputEvents}>
    <fieldset disabled={create.isPending} className={`min-w-0 space-y-3${compact ? ' min-h-0 overflow-y-auto' : ''}`}>
      <Textarea autoFocus required name="human_input" aria-label="原话" rows={2} placeholder="说一句你想做的事或发现的问题…"
        className={`min-h-[calc(2lh+1rem+2px)] max-h-[calc(4lh+1rem+2px)] leading-6${selection.over ? ' ring-2 ring-primary' : ''}`}
        value={words} onChange={event => setWords(event.target.value)} onKeyDown={event => {
          if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />
      <div className="flex flex-wrap items-center gap-2">
        <input name="project" aria-label="项目" value={project} onChange={event => setProject(event.target.value)}
          className={`${ticketField} flex-1 basis-28`} list={projectList} placeholder="项目（选填）" />
        <datalist id={projectList}>{context.projects.map(id => <option key={id} value={id} />)}</datalist>
        <NativeSelect aria-label="类型" value={type} className={ticketField} onChange={event => changeType(event.target.value as TicketType)}>
          {TICKET_TYPES.map(value => <option key={value} value={value}>{ticketTypeLabels[value]}</option>)}
        </NativeSelect>
        {parentKey ? <span title={context.byKey.get(parentKey)?.title} className="inline-flex max-w-full items-center rounded-full bg-surface-container pl-2 text-xs">
          <span className="truncate">父单 {parentKey}</span>
          <button type="button" aria-label="清除父单" className="size-8 shrink-0 text-base" onClick={() => setParent('')}>×</button>
        </span> : type !== 'epic' && <>
          <input required={type === 'subtask'} name="parent" aria-label="父单" placeholder={type === 'subtask' ? '父单号' : '父单（选填）'}
            className={`${ticketField} w-32`} list={parentList} value={parentInput}
            onChange={event => changeParent(event.target.value, (event.nativeEvent as InputEvent).data?.length === 1)}
            onBlur={event => changeParent(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
                event.preventDefault();
                changeParent(event.currentTarget.value);
              }
            }} />
          <datalist id={parentList}>{parents.map(row => <option key={row.key} value={row.key}>{row.title}</option>)}</datalist>
        </>}
        <TicketFilePicker selection={selection} disabled={create.isPending} />
      </div>
      {create.error && <p role="alert" className="text-destructive">{requestFailure(create.error, '创建失败：')}</p>}
    </fieldset>
    <DialogFooter className="flex-row items-center">
      <p className="mr-auto text-xs text-muted-foreground">{type === 'story' ? '频道 Bot 将提交补全提案，待你确认' : type === 'epic' ? '提交后可手动编辑标题与细节' : '提交后由频道 Bot 自动补全标题与细节'}</p>
      <Button type="button" size="sm" variant="ghost" disabled={create.isPending} onClick={onClose}>取消</Button>
      <Button type="submit" size="sm" disabled={create.isPending || !ready}>{create.isPending ? '创建中…' : '提交'}</Button>
    </DialogFooter>
  </form>;
}
