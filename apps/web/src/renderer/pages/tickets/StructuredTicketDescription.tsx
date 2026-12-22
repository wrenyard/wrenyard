import { cn } from 'cn';
import { Pencil } from 'lucide-react';
import { useMemo, useState, type FormEvent } from 'react';
import type { EpicFields, StoryAcceptanceCriterion, StoryAcceptanceCriterionInput, StoryFieldsPatch } from '@wrenyard/protocol/workspace';
import type { WorkspaceBridge, WorkspaceResult } from '../../../workspace-bridge';
import { Button } from '../../components/ui/button';
import { NativeSelect } from '../../components/ui/native-select';
import { Textarea } from '../../components/ui/textarea';
import { useIntentMutation } from './IntentControls';
import { TicketDescription } from './TicketAttachmentMedia';
import { EvidenceGallery, galleryItem } from './EvidenceGallery';
import { useTicketSummaries } from '../../lib/ticket-queries';

type Ticket = WorkspaceResult<'ticket.get'>;
type StructuredTicket = Pick<Ticket, 'key' | 'type' | 'title' | 'status' | 'description' | 'human_input' | 'attachments' | 'epic_fields' | 'story_fields' | 'supersedes' | 'parent' | 'project'>;

const epicFields: readonly { key: keyof EpicFields; label: string }[] = [
  { key: 'background', label: '背景与问题' },
  { key: 'goals', label: '目标与成功指标' },
  { key: 'in_scope', label: '包含范围' },
  { key: 'out_of_scope', label: '暂不包含' },
  { key: 'milestones', label: '拆解里程碑' },
];

const givenWhenThen = [
  { key: 'given', label: 'Given' },
  { key: 'when', label: 'When' },
  { key: 'then', label: 'Then' },
] as const;

function blankCriterion(): StoryAcceptanceCriterionInput {
  return { given: '', when: '', then: '' };
}

function epicDraft(ticket: StructuredTicket): EpicFields {
  return ticket.epic_fields ?? { background: '', goals: '', in_scope: '', out_of_scope: '', milestones: '' };
}

function storyDraft(ticket: StructuredTicket): { user_value: string; acceptance_criteria: StoryAcceptanceCriterionInput[]; notes: string; supersedes: string } {
  return {
    user_value: ticket.story_fields?.user_value ?? '',
    acceptance_criteria: ticket.story_fields?.acceptance_criteria.map(({ given, when, then }) => ({ given, when, then })) ?? [blankCriterion()],
    notes: ticket.story_fields?.notes ?? '',
    supersedes: ticket.supersedes ?? '',
  };
}

type StoryParentOption = Pick<WorkspaceResult<'ticket.summaries'>[number], 'key' | 'title'>;

function storyParentLabel(row: StoryParentOption) {
  return `${row.key} ${row.title}`;
}

function storyParents(ticket: StructuredTicket, rows: WorkspaceResult<'ticket.summaries'> | undefined): StoryParentOption[] {
  const options: StoryParentOption[] = (rows ?? []).filter(row => row.type === 'epic' && row.project === ticket.project &&
    (row.status === 'backlog' || row.status === 'in_progress')).map(({ key, title }) => ({ key, title }));
  const current = ticket.parent ? (rows ?? []).find(row => row.key === ticket.parent) ?? {
    key: ticket.parent, title: ticket.parent, type: 'story' as const, project: ticket.project, status: 'backlog' as const,
  } : undefined;
  if (current && !options.some(row => row.key === current.key)) options.push(current);
  return options;
}

function hasText(value: string) {
  return value.trim().length > 0;
}

function EpicStructuredView({ fields }: { fields: EpicFields }) {
  return <div className="space-y-5" data-structured-ticket="epic">
    {epicFields.map(({ key, label }) => <section key={key} className="space-y-1.5">
      <h5 className="text-xs font-semibold text-muted-foreground">{label}</h5>
      <p className="select-text whitespace-pre-wrap text-[15px] leading-7 text-foreground">{fields[key]}</p>
    </section>)}
  </div>;
}

function checkedByLabel(actor: string | undefined) {
  if (!actor || actor === 'local' || actor === 'human' || actor === 'user') return '你';
  if (actor === 'ticket-bot' || actor.startsWith('story-bot:')) return '单据助手';
  if (actor.startsWith('bot:')) return '项目 Bot';
  return actor;
}

function StoryEvidenceGrid({ criterion, index }: { criterion: StoryAcceptanceCriterion; index: number }) {
  const evidence = (criterion.evidence ?? []).map(item => {
    const filename = item.uri.split('/').at(-1) || item.ticket_key;
    return { ...galleryItem(item.ticket_key, item), label: `${item.ticket_key} · ${filename}` };
  });
  if (!evidence.length) return null;
  return <EvidenceGallery items={evidence} thumbnailGrid ariaLabel={`AC ${index + 1} 证据`} />;
}

function StoryAcceptanceCriterionCard({ criterion, index, ticket, api, generation, offline }: {
  criterion: StoryAcceptanceCriterion; index: number; ticket: StructuredTicket; api: WorkspaceBridge; generation: number; offline: boolean;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [failure, setFailure] = useState('');
  const mutation = useIntentMutation(generation, ticket.key);
  const status = criterion.status === 'passed' ? '已通过' : criterion.status === 'failed' ? '未通过' : '待验收';
  const disabled = offline || ticket.status === 'cancelled' || mutation.isPending;
  const mark = (next: StoryAcceptanceCriterion['status']) => {
    setMenuOpen(false);
    setFailure('');
    mutation.mutate(() => api.ticket.storyAc.mark({ key: ticket.key, id: criterion.id, status: next, actor: 'local' }), {
      onError: error => setFailure(error instanceof Error ? error.message : '更新验收状态失败'),
    });
  };
  return <article className="rounded-lg border border-border/70 bg-surface-container-low/40 p-3" data-acceptance-criterion={criterion.id}>
    <header className="mb-2.5 flex flex-wrap items-center gap-2">
      <div className="relative">
        <button type="button" aria-label={`AC ${index + 1} 状态：${status}`} aria-haspopup="menu" aria-expanded={menuOpen}
          disabled={disabled} data-acceptance-status={criterion.status}
          className={cn('inline-flex min-h-8 items-center gap-1.5 rounded-md px-2 text-xs font-medium transition-colors disabled:cursor-default disabled:opacity-80',
            criterion.status === 'passed' ? 'bg-success/15 text-success' : criterion.status === 'failed' ? 'bg-destructive/15 text-destructive' : 'bg-surface-container text-muted-foreground')}
          onClick={() => setMenuOpen(open => !open)}>
          <span aria-hidden="true">{criterion.status === 'passed' ? '✓' : criterion.status === 'failed' ? '!' : '□'}</span>AC {index + 1} 状态：{status}
        </button>
        {menuOpen && <div role="menu" className="absolute left-0 top-full z-20 mt-1 min-w-36 rounded-md border border-border bg-popover p-1 text-popover-foreground shadow-(--shadow-popover)">
          <button type="button" role="menuitem" className="block w-full rounded px-2 py-1.5 text-left text-xs hover:bg-surface-container" onClick={() => mark('passed')}>标记通过</button>
          <button type="button" role="menuitem" className="block w-full rounded px-2 py-1.5 text-left text-xs hover:bg-surface-container" onClick={() => mark('failed')}>标记未通过</button>
          <button type="button" role="menuitem" className="block w-full rounded px-2 py-1.5 text-left text-xs hover:bg-surface-container" onClick={() => mark('pending')}>重置为待验收</button>
        </div>}
      </div>
      {criterion.note && <p className="text-xs text-muted-foreground">{checkedByLabel(criterion.checked_by)}：{criterion.note}</p>}
    </header>
    <dl className="grid grid-cols-[4.5rem_minmax(0,1fr)] gap-x-3 gap-y-2 text-sm leading-6">
      {givenWhenThen.map(({ key, label }) => <div key={key} className="contents">
        <dt className="font-mono text-xs font-semibold text-muted-foreground">{label}</dt>
        <dd className="select-text whitespace-pre-wrap">{criterion[key]}</dd>
      </div>)}
    </dl>
    <div className="mt-3"><StoryEvidenceGrid criterion={criterion} index={index} /></div>
    {failure && <p role="alert" className="mt-2 text-xs text-destructive">{failure}</p>}
  </article>;
}

function StoryStructuredView({ fields, ticket, api, generation, offline }: {
  fields: NonNullable<StructuredTicket['story_fields']>; ticket: StructuredTicket; api: WorkspaceBridge; generation: number; offline: boolean;
}) {
  return <div className="space-y-6" data-structured-ticket="story">
    <section className="space-y-1.5">
      <h5 className="text-xs font-semibold text-muted-foreground">用户价值描述</h5>
      <p className="select-text whitespace-pre-wrap text-[15px] leading-7 text-foreground">{fields.user_value}</p>
    </section>
    <section className="space-y-3">
      <h5 className="text-xs font-semibold text-muted-foreground">验收标准</h5>
      <div className="space-y-4">
        {fields.acceptance_criteria.map((criterion, index) => <StoryAcceptanceCriterionCard key={criterion.id} criterion={criterion} index={index}
          ticket={ticket} api={api} generation={generation} offline={offline} />)}
      </div>
    </section>
    {hasText(fields.notes ?? '') && <section className="space-y-1.5">
      <h5 className="text-xs font-semibold text-muted-foreground">补充说明 / 边界</h5>
      <p className="select-text whitespace-pre-wrap text-[15px] leading-7 text-foreground">{fields.notes}</p>
    </section>}
  </div>;
}

function FieldEditor({ label, value, onChange, required = true, rows = 3, ariaLabel = label }: {
  label: string; value: string; onChange: (value: string) => void; required?: boolean; rows?: number; ariaLabel?: string;
}) {
  return <label className="block space-y-1.5">
    <span className="text-xs font-medium text-muted-foreground">{label}{required && <span className="ml-1 text-destructive">必填</span>}</span>
    <Textarea aria-label={ariaLabel} rows={rows} required={required} value={value} onChange={event => onChange(event.target.value)} className="bg-surface-canvas" />
  </label>;
}

function StructuredTicketEditor({ ticket, api, generation, onCancel, onSaved }: {
  ticket: StructuredTicket; api: WorkspaceBridge; generation: number; onCancel: () => void; onSaved: () => void;
}) {
  const mutation = useIntentMutation(generation, ticket.key);
  const { data: summaryRows } = useTicketSummaries(api.ticket, generation, { type: ['epic', 'story'], project: ticket.project, includeArchived: true }, ticket.type === 'story');
  const parentOptions = useMemo(() => storyParents(ticket, summaryRows), [ticket, summaryRows]);
  const [title, setTitle] = useState(ticket.title);
  const [epic, setEpic] = useState(() => epicDraft(ticket));
  const [story, setStory] = useState(() => storyDraft(ticket));
  const [storyParent, setStoryParent] = useState(ticket.parent ?? '');
  const isEpic = ticket.type === 'epic';
  const validEpic = epicFields.every(({ key }) => hasText(epic[key]));
  const validStory = hasText(story.user_value) && story.acceptance_criteria.length > 0 && story.acceptance_criteria.every(criterion =>
    hasText(criterion.given) && hasText(criterion.when) && hasText(criterion.then));
  const canSave = hasText(title) && (isEpic ? validEpic : validStory) && !mutation.isPending;
  function updateCriterion(index: number, key: keyof StoryAcceptanceCriterionInput, value: string) {
    setStory(current => ({ ...current, acceptance_criteria: current.acceptance_criteria.map((criterion, criterionIndex) =>
      criterionIndex === index ? { ...criterion, [key]: value } : criterion) }));
  }
  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSave) return;
    const input = isEpic ? { title: title.trim(), epic_fields: {
      background: epic.background.trim(), goals: epic.goals.trim(), in_scope: epic.in_scope.trim(),
      out_of_scope: epic.out_of_scope.trim(), milestones: epic.milestones.trim(),
    } satisfies EpicFields }
      : { title: title.trim(),
        ...(storyParent !== (ticket.parent ?? '') && { parent: storyParent || null }),
        story_fields: {
          user_value: story.user_value.trim(),
          acceptance_criteria: story.acceptance_criteria.map(criterion => ({ given: criterion.given.trim(), when: criterion.when.trim(), then: criterion.then.trim() })),
          ...(hasText(story.notes) ? { notes: story.notes.trim() } : { notes: null }),
        } satisfies StoryFieldsPatch,
        ...(story.supersedes.trim() !== (ticket.supersedes ?? '') && { supersedes: story.supersedes.trim() ? story.supersedes.trim().toUpperCase() : null }),
      };
    mutation.mutate(() => api.ticket.update({ key: ticket.key, ...input }), { onSuccess: onSaved });
  }
  return <form aria-label={isEpic ? '编辑 Epic' : '编辑 Story'} className="space-y-4" onSubmit={save}>
    <FieldEditor label="标题" ariaLabel="单据标题" value={title} onChange={setTitle} rows={1} />
    {isEpic ? epicFields.map(({ key, label }) => <FieldEditor key={key} label={label} value={epic[key]} onChange={value => setEpic(current => ({ ...current, [key]: value }))} />)
      : <>
        <label className="block space-y-1.5">
          <span className="text-xs font-medium text-muted-foreground">所属 Epic</span>
          <NativeSelect aria-label="所属 Epic" value={storyParent} onChange={event => setStoryParent(event.target.value)} className="h-9 w-full rounded-md border-border bg-surface-canvas text-sm text-foreground">
            <option value="">无 Epic（独立 Story）</option>
            {parentOptions.map(row => <option key={row.key} value={row.key}>{storyParentLabel(row)}</option>)}
          </NativeSelect>
        </label>
        <FieldEditor label="用户价值描述" value={story.user_value} onChange={value => setStory(current => ({ ...current, user_value: value }))} />
        <section className="space-y-3" aria-label="验收标准">
          <div className="flex items-center justify-between"><h5 className="text-xs font-medium text-muted-foreground">验收标准<span className="ml-1 text-destructive">必填</span></h5>
            <span className="text-xs text-muted-foreground">{story.acceptance_criteria.length} 条</span></div>
          {story.acceptance_criteria.map((criterion, index) => <fieldset key={index} className="space-y-2 rounded-lg border border-border/70 p-3">
            <legend className="px-1 text-sm font-medium">AC {index + 1}</legend>
            {givenWhenThen.map(({ key, label }) => <FieldEditor key={key} label={label} ariaLabel={`AC ${index + 1} ${label}`} value={criterion[key]}
              onChange={value => updateCriterion(index, key, value)} />)}
            {story.acceptance_criteria.length > 1 && <Button type="button" size="sm" variant="ghost" onClick={() => setStory(current => ({ ...current,
              acceptance_criteria: current.acceptance_criteria.filter((_, criterionIndex) => criterionIndex !== index),
            }))}>删除 AC</Button>}
          </fieldset>)}
          <Button type="button" size="sm" variant="outline" onClick={() => setStory(current => ({ ...current, acceptance_criteria: [...current.acceptance_criteria, blankCriterion()] }))}>添加 AC</Button>
        </section>
        <FieldEditor label="补充说明 / 边界" required={false} value={story.notes} onChange={value => setStory(current => ({ ...current, notes: value }))} />
        <label className="block space-y-1.5">
          <span className="text-xs font-medium text-muted-foreground">取代旧 Story</span>
          <input aria-label="取代旧 Story" className="h-9 w-full rounded-md border border-border bg-surface-canvas px-2 text-sm" value={story.supersedes}
            placeholder="填写旧 Story 单号，如 WY-12" onChange={event => setStory(current => ({ ...current, supersedes: event.target.value }))} />
          <span className="text-xs text-muted-foreground">保存后，未完结的旧 Story 及其排队任务会被取消。</span>
        </label>
      </>}
    {mutation.error && <p role="alert" className="text-sm text-destructive">保存失败：{mutation.error.message}</p>}
    <div className="flex justify-end gap-2">
      <Button type="button" size="sm" variant="ghost" disabled={mutation.isPending} onClick={onCancel}>取消</Button>
      <Button type="submit" size="sm" disabled={!canSave}>{mutation.isPending ? '保存中…' : '保存'}</Button>
    </div>
  </form>;
}

export function StructuredTicketDescription({ ticket, api, generation, offline, pending, failure }: {
  ticket: StructuredTicket; api: WorkspaceBridge; generation: number; offline: boolean; pending: boolean; failure?: string;
}) {
  const [editing, setEditing] = useState(false);
  const locked = ticket.type === 'story' && ticket.status !== 'backlog';
  const canEdit = !offline && !locked && (ticket.type === 'epic' || ticket.type === 'story') && !!api.ticket.update;
  const structured = ticket.type === 'epic' ? ticket.epic_fields !== undefined : ticket.story_fields !== undefined;
  if (editing) return <section aria-label={ticket.type === 'epic' ? 'Epic 结构化内容' : 'Story 结构化内容'} className="mt-7 min-w-0 space-y-2 text-sm leading-6">
    <StructuredTicketEditor ticket={ticket} api={api} generation={generation} onCancel={() => setEditing(false)} onSaved={() => setEditing(false)} />
  </section>;
  if (!pending && !failure && !structured && !ticket.description?.trim() && !canEdit) return null;
  return <section aria-label={structured ? (ticket.type === 'epic' ? 'Epic 结构化内容' : 'Story 结构化内容') : ticket.human_input ? '补充细节' : '描述'} className="mt-7 min-w-0 space-y-3 text-sm leading-6">
    {(locked || canEdit || structured || ticket.human_input) && <header className="flex items-center justify-between">
      {locked && <p role="status" className="text-xs text-muted-foreground">需求已锁定，如需变更请新建 Story 并使用 supersedes 取代。</p>}
      {structured ? <h4 className="text-xs font-medium text-muted-foreground">{ticket.type === 'epic' ? 'Epic 内容' : 'Story 内容'}</h4>
        : ticket.human_input && <h4 className="text-xs font-medium text-muted-foreground">补充细节</h4>}
      {canEdit && <Button type="button" variant="ghost" size="sm" aria-label="编辑" onClick={() => setEditing(true)}><Pencil className="size-3.5" aria-hidden="true" />编辑</Button>}
    </header>}
    {pending && <p role="status" className="text-xs text-muted-foreground">频道 Bot 正在补全细节…</p>}
    {failure && <p role="status" className="text-xs text-muted-foreground">{failure}</p>}
    {!pending && !failure && (ticket.type === 'epic' && ticket.epic_fields ? <EpicStructuredView fields={ticket.epic_fields} />
      : ticket.type === 'story' && ticket.story_fields ? <StoryStructuredView fields={ticket.story_fields} ticket={ticket} api={api} generation={generation} offline={offline} />
        : <TicketDescription ticket={ticket} />)}
  </section>;
}
