import type { ReactNode } from 'react';
import { cn } from 'cn';
import { ArrowLeft, Bot, CalendarClock, FileText, History, Images, Maximize2, MessageSquareText, Minimize2, Activity, Plug, Scale, GitCompareArrows, SquareTerminal, X, type LucideIcon } from 'lucide-react';
import { Button } from '../../components/ui/button';
import { platformLabel } from '../../lib/connector-labels';
import { backSidePanel, closeSidePanel, toggleSidePanelFullscreen, type DetailEntry } from '../../lib/side-panel';
import { normalizeRichCard } from '../../pages/channels/RichCard';

export function detailPresentation(entry: DetailEntry): { label: string; title: string; icon: LucideIcon } {
  if (entry.channelPanel) {
    const panel = entry.channelPanel;
    if (panel.view === 'thread') return { label: 'Thread', title: '频道 Thread', icon: MessageSquareText };
    const card = normalizeRichCard(panel.card);
    switch (card.kind) {
      case 'evidence': return { label: `证据 · ${card.ticketKey}`, title: card.summary || '交付证据', icon: Images };
      case 'decision': return { label: '决策', title: card.prompt, icon: Scale };
      case 'live-run': return { label: '运行记录', title: card.summary, icon: Activity };
      case 'diff': return { label: `Diff · ${card.ticketKey}`, title: card.summary || `单据变更 · ${card.ticketKey}`, icon: GitCompareArrows };
      case 'ticket': return { label: card.ticketKey, title: card.title, icon: FileText };
    }
  }
  const target = entry.target!;
  switch (target.view) {
    case 'work-decision': return { label: '频道决策', title: '频道决策', icon: Scale };
    case 'ticket': return { label: target.ticketKey, title: `单据工作台 · ${target.ticketKey}`, icon: FileText };
    case 'transcript': return { label: target.label ?? '单据会话', title: target.label ?? '单据会话', icon: SquareTerminal };
    case 'ticket-file': return { label: target.name, title: `单据附件 · ${target.name}`, icon: FileText };
    case 'ticket-diff': return { label: `Diff · ${target.ticketKey}`, title: `单据变更 · ${target.ticketKey}`, icon: GitCompareArrows };
    case 'ticket-record': return { label: target.name, title: `讨论串记录 · ${target.name}`, icon: FileText };
    case 'ticket-evidence-detail': return { label: `证据 · ${target.ticketKey}`, title: '验收条目详情', icon: Images };
    case 'thread': return { label: 'Thread', title: '讨论串', icon: MessageSquareText };
    case 'evidence': return { label: `证据 · ${target.card.ticketKey}`, title: target.card.summary || '验收证据', icon: Images };
    case 'bot-profile': return { label: '机器人资料', title: '机器人资料', icon: Bot };
    case 'bot-connectors': return { label: '外部连接', title: '外部连接', icon: Plug };
    case 'bot-connector-editor': {
      const text = target.connector ? `编辑 ${platformLabel(target.connector.platform)} 连接` : '添加外部连接';
      return { label: text, title: text, icon: Plug };
    }
    case 'bot-routines': return { label: '例行任务', title: '例行任务', icon: CalendarClock };
    case 'bot-routine-detail': {
      const text = target.routineTitle || '例行任务详情';
      return { label: text, title: text, icon: CalendarClock };
    }
    case 'bot-routine-history': return { label: '运行历史', title: '运行历史', icon: History };
  }
}

export function DetailHeader({ entry, fullscreen, canBack, closeOnBack = false, showFullscreen = true, workCanvas = false, actions, label: replacement }: {
  entry: DetailEntry; fullscreen: boolean; canBack: boolean; closeOnBack?: boolean; showFullscreen?: boolean; workCanvas?: boolean; actions?: ReactNode; label?: ReactNode;
}) {
  const { label, title, icon: Icon } = detailPresentation(entry);
  const action = fullscreen ? '还原宽度' : '全屏展开';
  return <header className={cn('flex h-11 shrink-0 items-center gap-1 px-2', !replacement && 'border-b border-border')}>
    {showFullscreen && !workCanvas && <Button variant="ghost" size="icon-sm" aria-label={action} title={action} onClick={toggleSidePanelFullscreen}>
      {fullscreen ? <Minimize2 /> : <Maximize2 />}
    </Button>}
    {canBack && <Button variant="ghost" size="icon-sm" aria-label="返回" onClick={closeOnBack ? closeSidePanel : backSidePanel}><ArrowLeft /></Button>}
    {replacement ? <div className="min-w-0 flex-1 px-2">{replacement}</div> : <>
      <Icon className="size-3.5 shrink-0" aria-hidden="true" />
      <span className="min-w-0 flex-1 truncate font-mono text-xs" title={title}>{label}</span>
    </>}
    {actions}
    {!workCanvas && <Button variant="ghost" size="icon-sm" aria-label="关闭详情" onClick={closeSidePanel}><X /></Button>}
  </header>;
}
