import { X } from 'lucide-react';
import { useState } from 'react';
import { useMutation } from '@tanstack/react-query';
import { botActivityLabel, ticketElapsedLabel, type BotActivity, type SessionPlanSummary } from '@wrenyard/protocol/common';
import { cn } from 'cn';
import type { WorkspaceResult } from '../../../workspace-bridge';
import { ClientIcon } from '../../components/ClientIcon';
import { StatusDotSlot } from '../../components/status-label';
import { WorkStatusIcon } from '../../components/WorkStatusIcon';
import { useNow } from '../../hooks/use-now';
import { useShellLayout } from '../../lib/layout';
import { compactModelLabel, resolveModelDisplayParts, useModelDisplayCatalog } from '../../lib/model-display';
import { DEVICE_OFFLINE_NOTICE, requestFailure } from '../../lib/offline-owner';
import { normalizeRoleText } from '../../lib/role-labels';
import { formatLiveStage, pauseCause, type WorkStatus } from '../board/model';
import { ComposerPicker, ComposerShell } from '../channels/ComposerShell';
import { ticketFileAccept, useTicketFiles } from './TicketFilePicker';
import type { CiReveal } from './TicketThread';

type Ticket = WorkspaceResult<'ticket.get'>;
type LiveStage = NonNullable<Ticket['live_stage']>;
type TicketCiItem = Ticket['ci']['items'][number];

function liveStageStatus(stage: LiveStage, pause: Ticket['upstream_paused']): WorkStatus {
  if (stage.kind === 'waiting_backoff' || stage.phase === 'waiting') {
    return { kind: 'paused', cause: pauseCause(pause), resumeAt: stage.retry_at ?? pause?.resume_after, pause };
  }
  if (stage.phase === 'cooking' || stage.phase === 'reviewing' || stage.phase === 'merging') return stage.phase;
  if (stage.kind === 'worker' || stage.kind === 'preflight' || stage.kind === 'acceptance') return 'cooking';
  if (stage.kind === 'reviewer' || stage.kind === 'planner' || stage.kind === 'ticket_bot') return 'reviewing';
  return 'merging';
}

function resolveLiveAction(
  stage: LiveStage,
  disabled: boolean,
  ciItems: readonly TicketCiItem[] | undefined,
  onRevealSession?: (sessionId: string) => void,
  onRevealCi?: (reveal: CiReveal) => void,
): { label: string; onClick: () => void } | undefined {
  if (disabled || !stage.inspect) return undefined;
  const target = stage.inspect;
  if (target.kind === 'session') {
    if (!onRevealSession || !target.sessionId) return undefined;
    return { label: '查看会话', onClick: () => onRevealSession(target.sessionId) };
  }
  if (target.kind === 'ci') {
    const item = ciItems?.[target.index];
    if (!onRevealCi || !item) return undefined;
    const sourceIndex = ciItems.slice(0, target.index).filter(other => other.source === item.source).length;
    return {
      label: '查看日志',
      onClick: () => onRevealCi({ command: item.command, source: item.source, index: sourceIndex }),
    };
  }
  return undefined;
}

const composerStatusRow = 'mb-1.5 flex min-w-0 items-center gap-2 px-3 text-xs leading-5 text-muted-foreground';
const composerStatusIconSlot = 'inline-flex size-5 shrink-0 items-center justify-center';

function LiveStageStatus({ stage, pause, plan, compact, action }: {
  stage: LiveStage;
  pause?: Ticket['upstream_paused'];
  plan?: SessionPlanSummary;
  compact: boolean;
  action?: { label: string; onClick: () => void };
}) {
  const now = useNow();
  const modelCatalog = useModelDisplayCatalog();
  const retry = stage.retry_at && Date.parse(stage.retry_at);
  const start = stage.started_at && Date.parse(stage.started_at);
  const clock = retry ? retry > now ? `${ticketElapsedLabel(retry - now)}后重试` : '等待重试' : start ? ticketElapsedLabel(now - start) : undefined;
  const target = stage.inspect;
  const formatted = formatLiveStage(stage, pause);
  const detailParts = formatted.detail && target?.kind === 'session' ? resolveModelDisplayParts(formatted.detail, modelCatalog) : undefined;
  const detail = detailParts ? detailParts.label : formatted.detail;
  const activePlan = plan ?? stage.plan;
  const stageLabel = normalizeRoleText(formatted.label);
  const headline = [stageLabel, detail].filter(Boolean).join(' · ');
  const planSummary = activePlan ? `${activePlan.completed}/${activePlan.total}${activePlan.current ? ` ${activePlan.current}` : ''}` : undefined;
  const title = [headline, planSummary].filter(Boolean).join(' · ');
  const status = liveStageStatus(stage, pause);
  const isWaiting = typeof status === 'object' && status.kind === 'paused';
  return (
    <div
      role="status"
      aria-live="polite"
      aria-label="当前活动"
      data-event="live"
      className={cn(
        composerStatusRow,
        compact && 'min-h-8',
      )}
    >
      <span data-live={isWaiting ? undefined : ''} className={composerStatusIconSlot}>
        <WorkStatusIcon status={status} />
      </span>
      <span className="min-w-0 flex-1 truncate" title={title}>
        {detailParts ? (
          <>
            {stageLabel}
            {' · '}
            <ClientIcon
              client={detailParts.clientId}
              label={detailParts.clientIcon !== 'unknown' ? detailParts.client : undefined}
              size={13}
              className="mr-1 inline-block align-[-0.18em]"
            />
            {compactModelLabel(detailParts)}
          </>
        ) : headline}
        {activePlan && (
          <>
            <span className="mx-1 text-muted-foreground/60">·</span>
            <span data-slot="live-plan-count" className="font-mono tabular-nums text-foreground/80">
              {activePlan.completed}/{activePlan.total}
            </span>
            {activePlan.current && (
              <span data-slot="live-plan-current" className="ml-1 text-foreground/85">
                {activePlan.current}
              </span>
            )}
          </>
        )}
      </span>
      {clock && <span className="shrink-0 tabular-nums">{clock}</span>}
      {action && (
        <button
          type="button"
          className={cn(
            'shrink-0 cursor-pointer text-left underline decoration-current/40 underline-offset-2 hover:decoration-current focus-visible:outline-ring pointer-coarse:min-h-11',
            compact ? 'min-h-11' : 'min-h-6',
          )}
          onClick={action.onClick}
        >
          {action.label}
        </button>
      )}
    </div>
  );
}

/** The ticket thread composer: the channel composer shell with persistent live status and every ticket attachment type. */
export function TicketThreadComposer({
  send,
  activity,
  botStage,
  liveStage,
  pause,
  livePlan,
  ciItems,
  onRevealCi,
  onRevealSession,
  disabled = false,
  initialDraft = '',
  onDraft,
}: {
  activity?: BotActivity;
  botStage?: boolean;
  liveStage?: LiveStage;
  pause?: Ticket['upstream_paused'];
  livePlan?: SessionPlanSummary;
  ciItems?: readonly TicketCiItem[];
  onRevealCi?: (reveal: CiReveal) => void;
  onRevealSession?: (sessionId: string) => void;
  send: (message: string, files: File[]) => Promise<void>;
  initialDraft?: string;
  onDraft?: (draft: string) => void;
  /** Set while the device of the ticket is offline: a message would wait for it. */
  disabled?: boolean;
}) {
  const compact = useShellLayout() === 'compact';
  const [draft, setLocalDraft] = useState(initialDraft);
  const setDraft = (next: string) => { setLocalDraft(next); onDraft?.(next); };
  const action = useMutation({ mutationFn: ({ message, files }: { message: string; files: File[] }) => send(message, files),
    retry: false, onSuccess: () => { setDraft(''); selection.clear(); } });
  const selection = useTicketFiles(action.isPending || disabled);
  const images = selection.files.every(file => file.type.startsWith('image/'));
  const canSend = !disabled && !action.isPending && (!!draft.trim() || !!selection.files.length);
  const placeholder = disabled ? DEVICE_OFFLINE_NOTICE : '给单据助手发消息…';
  const activeActivity = activity && activity.status !== 'failed' ? activity : undefined;
  const effectiveBotStage = botStage ?? liveStage?.kind === 'ticket_bot';
  const routerStage = !disabled && liveStage && liveStage.kind !== 'ticket_bot' ? liveStage : undefined;
  const showRouterStage = !!routerStage && !action.isPending;
  const liveAction = showRouterStage ? resolveLiveAction(routerStage, disabled, ciItems, onRevealSession, onRevealCi) : undefined;
  const showBotStatus = !disabled && !showRouterStage && (action.isPending || !!activeActivity || (activity?.status !== 'failed' && effectiveBotStage));
  const botAction = activeActivity ? botActivityLabel(activeActivity) : action.isPending ? '正在输入…' : '正在思考…';
  const botStatusText = `单据助手 · ${botAction}`;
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
    {showRouterStage ? (
      <LiveStageStatus stage={routerStage} pause={pause} plan={livePlan} compact={compact} action={liveAction} />
    ) : showBotStatus ? (
      <div role="status" aria-live="polite" data-bot-activity="ticket-bot"
        className={cn(
          composerStatusRow,
          'h-5 overflow-hidden',
          compact && 'h-6',
        )}>
        <StatusDotSlot className="size-5" tone="running" />
        <span className="min-w-0 flex-1 truncate" title={botStatusText}>{botStatusText}</span>
      </div>
    ) : null}
    {composer}
  </>;
}
