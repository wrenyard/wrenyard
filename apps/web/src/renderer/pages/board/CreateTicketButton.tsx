import { createContext, useContext, useEffect, useId, useMemo, useRef, useState, type FormEvent, type ReactElement, type ReactNode, type RefObject } from 'react';
import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { Plus } from 'lucide-react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { TICKET_TYPES, type TicketType } from '@wrenyard/protocol/common';
import type { EpicFields, StoryAcceptanceCriterionInput } from '@wrenyard/protocol/workspace';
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
import { canParent, canSelectParent, parentOptions, readCreateRecents, rememberCreation, storyParents, ticketCreationContext, type CreateDefaults } from './create-context';
import { ticketField } from './TicketFilters';
import { ticketTypeLabels } from './model';
import { TicketFilePicker, uploadTicketFiles, useTicketFiles } from '../tickets/TicketFilePicker';

type Scope = { api: WorkspaceBridge; generation: number; workspaceScope?: string };
type Props = Scope & CreateDefaults & { label?: string; icon?: boolean; className?: string };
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

export function CreateTicketButton({ api, generation, label, icon, className, ...defaults }: Props) {
  const compact = useShellLayout() === 'compact';
  return <CreateTicketTrigger api={api} generation={generation} defaults={defaults}>
    {label ? <Button variant="outline" size="sm" aria-label={label} className={cn('shrink-0', className)}>
        {icon && <Plus className="size-3.5" aria-hidden="true" />}
        {label}
      </Button>
      : compact ? <Button size="icon" aria-label="新建单据"
        className="fixed right-[calc(1rem+var(--safe-right))] bottom-[calc(var(--mobile-tabbar-height)+var(--safe-bottom)+1rem)] z-30 size-13 rounded-full shadow-lg transition-transform hover:bg-primary/90 active:scale-95">
        <Plus className="size-6" aria-hidden="true" />
      </Button>
      : <Button variant="ghost" size="icon-sm" className={cn('border-0 text-muted-foreground', className)} aria-label="新建单据" title="新建单据"><Plus /></Button>}
  </CreateTicketTrigger>;
}

export function CreateTicketShortcut({ api, generation, project, parent, className }: Scope & {
  project: string | null; parent?: { key: string; type: TicketType }; className?: string;
}) {
  const label = parent ? `在 ${parent.key} 下新建子单` : `在 ${project || '无项目'} 下新建单据`;
  return <CreateTicketTrigger api={api} generation={generation} defaults={{
    defaultType: parent?.type === 'story' ? 'task' : 'story', parent: parent?.key, defaultProject: project ?? '', projects: [],
  }}>
    <Button variant="ghost" size="icon-sm" aria-label={label} title={parent ? '新建子单' : label}
      className={cn('border-0 text-muted-foreground [@media(hover:none)]:-my-2 [@media(hover:none)]:-mr-2 [@media(hover:none)]:size-11', className)}>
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
  const [wordsByType, setWordsByType] = useState<Partial<Record<TicketType, string>>>({});
  const [parentInput, setParentInput] = useState('');
  const [structuredTitles, setStructuredTitles] = useState({ epic: '', story: '' });
  const [epicFields, setEpicFields] = useState<EpicFields>({ background: '', goals: '', in_scope: '', out_of_scope: '', milestones: '' });
  const [storyFields, setStoryFields] = useState<{ user_value: string; acceptance_criteria: StoryAcceptanceCriterionInput[]; notes: string }>({
    user_value: '', acceptance_criteria: [{ given: '', when: '', then: '' }], notes: '',
  });
  const [supersedes, setSupersedes] = useState('');
  const type = chosenType ?? prefill.type;
  const project = chosenProject ?? prefill.defaultProject;
  const parentKey = type === 'epic' ? '' : chosenParent ?? prefill.parent ?? '';
  const words = wordsByType[type] ?? '';
  const title = type === 'epic' || type === 'story' ? structuredTitles[type] : '';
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
    if (type !== 'story') {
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
      return;
    }
    const normalized = value.trim();
    const row = parents.find(candidate => candidate.key.toUpperCase() === normalized.toUpperCase() || candidate.title.trim().toLowerCase() === normalized.toLowerCase());
    // Keep a typed prefix editable when another ticket number starts with it.
    const prefix = typing && row && [...context.byKey.keys()].some(key => key !== row.key && key.startsWith(row.key));
    if (row && !prefix && canSelectParent(type, row)) {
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
  const epicReady = !!title.trim() && Object.values(epicFields).every(value => value.trim());
  const storyReady = !!title.trim() && !!storyFields.user_value.trim() && storyFields.acceptance_criteria.length > 0 &&
    storyFields.acceptance_criteria.every(criteria => criteria.given.trim() && criteria.when.trim() && criteria.then.trim()) && !parentInput.trim();
  const ready = type === 'epic' ? epicReady : type === 'story' ? storyReady : !!words.trim() && !parentInput.trim() && (type !== 'subtask' || !!parentKey);
  function updateEpicField(field: keyof EpicFields, value: string) {
    setEpicFields(previous => ({ ...previous, [field]: value }));
  }
  function updateStoryField(field: 'user_value' | 'notes', value: string) {
    setStoryFields(previous => ({ ...previous, [field]: value }));
  }
  function updateCriterion(index: number, field: keyof StoryAcceptanceCriterionInput, value: string) {
    setStoryFields(previous => ({
      ...previous,
      acceptance_criteria: previous.acceptance_criteria.map((criteria, item) => item === index ? { ...criteria, [field]: value } : criteria),
    }));
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!ready || submitting.current) return;
    submitting.current = true;
    const common = { type, project: project.trim() || null, ...(parentKey && { parent: parentKey }) };
    const input = type === 'epic'
      ? { ...common, title: title.trim(), epic_fields: epicFields }
      : type === 'story'
        ? { ...common, title: title.trim(), story_fields: { user_value: storyFields.user_value, acceptance_criteria: storyFields.acceptance_criteria,
          ...(storyFields.notes.trim() && { notes: storyFields.notes }) }, ...(supersedes.trim() && { supersedes: supersedes.trim().toUpperCase() }) }
        : { ...common, human_input: words };
    create.mutate({ files: selection.files, input });
  }
  const requiredHint = (value: string) => !value.trim() && <span className="text-xs text-destructive">必填</span>;
  const structuredField = (label: string, name: string, value: string, onChange: (value: string) => void, placeholder: string) => <label className="block space-y-1">
    <span className="flex items-center gap-2 text-sm font-medium">{label} {requiredHint(value)}</span>
    <Textarea name={name} aria-label={label} required rows={2} value={value} placeholder={placeholder} onChange={event => onChange(event.target.value)} />
  </label>;
  return <form className={compact ? 'grid min-h-0 min-w-0 grid-rows-[minmax(0,1fr)_auto] gap-3' : 'min-w-0 space-y-3'} onSubmit={submit} {...selection.inputEvents}>
    <fieldset disabled={create.isPending} className={`min-w-0 space-y-3${compact ? ' min-h-0 overflow-y-auto' : ''}`}>
      {type === 'epic' && <>
        <label className="block space-y-1"><span className="flex items-center gap-2 text-sm font-medium">标题 {requiredHint(title)}</span>
          <input name="title" aria-label="标题" required className={`${ticketField} w-full`} value={title}
            onChange={event => {
              const value = event.target.value;
              setStructuredTitles(previous => ({ ...previous, epic: value }));
            }}
            onInput={event => {
              const value = event.currentTarget.value;
              setStructuredTitles(previous => ({ ...previous, epic: value }));
            }} /></label>
        {structuredField('背景与问题', 'background', epicFields.background, value => updateEpicField('background', value), '当前用户或业务遇到的问题…')}
        {structuredField('目标与成功指标', 'goals', epicFields.goals, value => updateEpicField('goals', value), '完成后用什么现象或数据判断成功…')}
        {structuredField('包含范围', 'in_scope', epicFields.in_scope, value => updateEpicField('in_scope', value), '本次必须覆盖的核心场景…')}
        {structuredField('暂不包含', 'out_of_scope', epicFields.out_of_scope, value => updateEpicField('out_of_scope', value), '本次明确砍掉或延后的边界…')}
        {structuredField('拆解里程碑', 'milestones', epicFields.milestones, value => updateEpicField('milestones', value), '阶段闭环规划…')}
      </>}
      {type === 'story' && <>
        <label className="block space-y-1"><span className="flex items-center gap-2 text-sm font-medium">标题 {requiredHint(title)}</span>
          <input name="title" aria-label="标题" required className={`${ticketField} w-full`} value={title}
            onChange={event => {
              const value = event.target.value;
              setStructuredTitles(previous => ({ ...previous, story: value }));
            }}
            onInput={event => {
              const value = event.currentTarget.value;
              setStructuredTitles(previous => ({ ...previous, story: value }));
            }} /></label>
        {structuredField('用户价值描述', 'user_value', storyFields.user_value, value => updateStoryField('user_value', value), '作为…我想要…以便于…')}
        <div className="space-y-3">
          <div className="flex items-center justify-between"><span className="text-sm font-medium">验收标准</span><span className="text-xs text-muted-foreground">每条填写 Given / When / Then</span></div>
          {storyFields.acceptance_criteria.map((criteria, index) => <div key={index} className="space-y-2 rounded-md border border-border/60 p-3">
            <div className="flex items-center justify-between"><span className="text-sm font-medium">验收标准 {index + 1}</span>
              <Button type="button" size="sm" variant="ghost" disabled={storyFields.acceptance_criteria.length === 1}
                onClick={() => setStoryFields(previous => ({ ...previous, acceptance_criteria: previous.acceptance_criteria.filter((_, item) => item !== index) }))}>删除</Button></div>
            {structuredField('Given', 'given', criteria.given, value => updateCriterion(index, 'given', value), '前置条件…')}
            {structuredField('When', 'when', criteria.when, value => updateCriterion(index, 'when', value), '触发动作…')}
            {structuredField('Then', 'then', criteria.then, value => updateCriterion(index, 'then', value), '预期结果…')}
          </div>)}
          <Button type="button" size="sm" variant="outline" onClick={() => setStoryFields(previous => ({
            ...previous, acceptance_criteria: [...previous.acceptance_criteria, { given: '', when: '', then: '' }],
          }))}>新增验收标准</Button>
        </div>
        <label className="block space-y-1"><span className="text-sm font-medium">补充说明 / 边界</span>
          <Textarea name="notes" aria-label="补充说明 / 边界" rows={2} value={storyFields.notes} placeholder="选填" onChange={event => updateStoryField('notes', event.target.value)} /></label>
        <label className="block space-y-1"><span className="text-sm font-medium">取代旧 Story</span>
          <input name="supersedes" aria-label="取代旧 Story" className={`${ticketField} w-full`} value={supersedes}
            placeholder="填写旧 Story 单号，如 WY-12" onChange={event => setSupersedes(event.target.value)} />
          <span className="text-xs text-muted-foreground">保存后，未完结的旧 Story 及其排队任务会被取消。</span>
        </label>
      </>}
      {type !== 'epic' && type !== 'story' && <Textarea autoFocus required name="human_input" aria-label="原话" rows={2} placeholder="说一句你想做的事或发现的问题…"
        className={`min-h-[calc(2lh+1rem+2px)] max-h-[calc(4lh+1rem+2px)] leading-6${selection.over ? ' ring-2 ring-primary' : ''}`}
        value={words} onChange={event => setWordsByType(previous => ({ ...previous, [type]: event.target.value }))} onKeyDown={event => {
          if (event.key !== 'Enter' || !(event.metaKey || event.ctrlKey) || event.nativeEvent.isComposing || event.keyCode === 229) return;
          event.preventDefault();
          event.currentTarget.form?.requestSubmit();
        }} />}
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
      <p className="mr-auto text-xs text-muted-foreground">{type === 'story' || type === 'epic' ? '结构化字段将直接创建单据' : '提交后由频道 Bot 自动补全标题与细节'}</p>
      <Button type="button" size="sm" variant="ghost" disabled={create.isPending} onClick={onClose}>取消</Button>
      <Button type="submit" size="sm" disabled={create.isPending || !ready}>{create.isPending ? '创建中…' : '提交'}</Button>
    </DialogFooter>
  </form>;
}
