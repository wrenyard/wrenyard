import { useSyncExternalStore } from 'react';
import type { ConnectorRecord } from '@wrenyard/protocol/agent';
import type { DiffCardPayload, EvidenceCardPayload, RichCardPayload } from '@wrenyard/protocol/channel';
import type { DetailTab } from '../pages/tickets/workbench-state';

export type ChannelPanelTarget =
  | { view: 'thread'; threadRootId: string; messageId?: string }
  | { view: 'evidence'; card: EvidenceCardPayload }
  | { view: 'ticket-diff'; ticketKey: string; card: DiffCardPayload }
  | { view: 'ticket'; card: Exclude<RichCardPayload, EvidenceCardPayload | DiffCardPayload>; text?: string };
export type ChannelPanel = ChannelPanelTarget & { channelId: string; generation: number };

export type SidePanelTarget = { generation: number } & (
  | { view: 'thread'; channelId: string; threadRootId: string }
  | { view: 'ticket'; ticketKey: string; automatic?: true; tab?: DetailTab }
  | { view: 'work-decision'; decisionKey: string }
  | { view: 'evidence'; card: EvidenceCardPayload }
  | { view: 'ticket-evidence-detail'; ticketKey: string; criterionId: string }
  | { view: 'transcript'; ticketKey: string; sessionId: string; label?: string }
  | { view: 'ticket-file'; ticketKey: string; fileId: string; name: string; sha256?: string; mime?: string }
  /** The diff of a ticket's changes; `scope` and `commit` pick what it opens on, all changes by default. */
  | { view: 'ticket-diff'; ticketKey: string; scope?: 'uncommitted' | 'commit'; commit?: string; file?: string }
  /** A folded thread record (a retired repair report) shown in full. */
  | { view: 'ticket-record'; ticketKey: string; messageId: string; name: string }
  /** A bot's personal profile drawer (desktop right panel / mobile secondary page). */
  | { view: 'bot-profile'; botId: string; botName?: string }
  /** Device-local external connectors bound to a bot, pushed from bot-profile. */
  | { view: 'bot-connectors'; botId: string; botName?: string }
  /** Add/edit wizard for an external connector under a bot, pushed from bot-connectors. */
  | { view: 'bot-connector-editor'; botId: string; botName?: string; connector?: ConnectorRecord; initialPlatform?: string }
  /** Local routines owned by a bot, pushed from bot-profile. */
  | { view: 'bot-routines'; botId: string; botName?: string }
  /** Single routine detail page, pushed from bot-routines. */
  | { view: 'bot-routine-detail'; botId: string; routineId: string; botName?: string; routineTitle?: string }
  /** Single routine execution history page, pushed from bot-routine-detail. */
  | { view: 'bot-routine-history'; botId: string; routineId: string; botName?: string; routineTitle?: string }
);

export type SidePanelViewId = SidePanelTarget['view'];

type DetailEntryInput =
  | { target: SidePanelTarget; channelPanel?: undefined }
  | { target?: undefined; channelPanel: ChannelPanel };
export type DetailEntry = DetailEntryInput & { id: string };

export interface DetailTrail {
  stack: readonly DetailEntry[];
  fullscreen: boolean;
  /** A full-page entry opened without a split view beneath it. */
  standalone?: boolean;
}

type ActiveView =
  | (SidePanelTarget & { channelPanel?: undefined })
  | { view: ChannelPanel['view']; channelPanel: ChannelPanel }
  | { view: null; channelPanel?: undefined };
type SidePanelState = DetailTrail & ActiveView;

export const EMPTY_DETAIL: DetailTrail = { stack: [], fullscreen: false };
let state: SidePanelState = { ...EMPTY_DETAIL, view: null };
const listeners = new Set<() => void>();

type DetailAction = 'open' | 'push' | 'back' | 'close' | 'fullscreen';
let navigateDetail: ((action: DetailAction, next: DetailTrail) => void) | undefined;

export function bindDetailHistory(navigate: typeof navigateDetail): () => void {
  navigateDetail = navigate;
  return () => { if (navigateDetail === navigate) navigateDetail = undefined; };
}

function cardIdentity(card: RichCardPayload): string {
  switch (card.kind) {
    case 'decision': return `decision:${card.decisionId}`;
    case 'live-run': return `run:${card.runId}`;
    case 'evidence': return `evidence:${card.ticketKey}:${card.summary}:${card.artifacts.map(artifact => artifact.uri).join('|')}`;
    default: return `${card.kind}:${card.ticketKey}`;
  }
}

function detailId(entry: DetailEntryInput): string {
  if (entry.channelPanel) {
    const panel = entry.channelPanel;
    const scope = `${panel.generation}:${panel.channelId}`;
    if (panel.view === 'thread') return `thread:${scope}:${panel.threadRootId}`;
    if (panel.view === 'ticket-diff') return `ticket-diff:${panel.generation}:${panel.ticketKey}`;
    // A ticket or evidence card is the same object as its board or workbench counterpart.
    if (panel.card.kind === 'ticket') return `ticket:${panel.generation}:${panel.card.ticketKey}`;
    return panel.card.kind === 'evidence' ? `card:${panel.generation}:${cardIdentity(panel.card)}` : `card:${scope}:${cardIdentity(panel.card)}`;
  }
  const target = entry.target!;
  switch (target.view) {
    case 'ticket': return `ticket:${target.generation}:${target.ticketKey}`;
    case 'work-decision': return `work-decision:${target.generation}:${target.decisionKey}`;
    case 'transcript': return `transcript:${target.generation}:${target.ticketKey}:${target.sessionId}`;
    case 'ticket-file': return `ticket-file:${target.generation}:${target.ticketKey}:${target.fileId}`;
    case 'ticket-diff': return `ticket-diff:${target.generation}:${target.ticketKey}`;
    case 'ticket-record': return `ticket-record:${target.generation}:${target.ticketKey}:${target.messageId}`;
    case 'thread': return `thread:${target.generation}:${target.channelId}:${target.threadRootId}`;
    case 'evidence': return `card:${target.generation}:${cardIdentity(target.card)}`;
    case 'ticket-evidence-detail': return `ticket-evidence-detail:${target.generation}:${target.ticketKey}:${target.criterionId}`;
    case 'bot-profile': return `bot-profile:${target.generation}:${target.botId}`;
    case 'bot-connectors': return `bot-connectors:${target.generation}:${target.botId}`;
    case 'bot-connector-editor': return `bot-connector-editor:${target.generation}:${target.botId}:${target.connector?.nodeKey ? `${target.connector.nodeKey}:` : ''}${target.connector?.id ?? target.initialPlatform ?? 'new'}`;
    case 'bot-routines': return `bot-routines:${target.generation}:${target.botId}`;
    case 'bot-routine-detail': return `bot-routine-detail:${target.generation}:${target.botId}:${target.routineId}`;
    case 'bot-routine-history': return `bot-routine-history:${target.generation}:${target.botId}:${target.routineId}`;
  }
}

export function makeDetailEntry(input: DetailEntryInput): DetailEntry {
  return { ...input, id: detailId(input) };
}

export function restoreDetail(trail: DetailTrail = EMPTY_DETAIL): void {
  const active = trail.stack.at(-1);
  const view = active?.channelPanel ? { view: active.channelPanel.view, channelPanel: active.channelPanel }
    : active?.target ?? { view: null };
  const next = { ...trail, ...view };
  if (state.stack === next.stack && state.fullscreen === next.fullscreen && state.standalone === next.standalone) return;
  state = next;
  for (const listener of listeners) listener();
}

function change(action: DetailAction, next: DetailTrail): void {
  if (navigateDetail) navigateDetail(action, next);
  else restoreDetail(next);
}

function openEntry(input: DetailEntryInput, { nested = false, split = false } = {}): void {
  const entry = makeDetailEntry(input);
  if (nested && state.stack.at(-1)?.id === entry.id) return;
  change(nested && state.stack.length ? 'push' : 'open', {
    stack: nested ? [...state.stack, entry] : [entry],
    fullscreen: !split && state.fullscreen, standalone: !split && state.standalone,
  });
}

export function openChannelPanel(panel: ChannelPanel, nested = false): void {
  openEntry({ channelPanel: panel }, { nested });
}

export function openSidePanel(target: SidePanelTarget, { split = false } = {}): void {
  openEntry({ target }, { split });
}

export function pushSidePanel(target: SidePanelTarget): void {
  openEntry({ target }, { nested: true });
}

export function isSidePanelOpen(panel: SidePanelState): boolean {
  return panel.stack.length > 0;
}

export function toggleSidePanelFullscreen(): void {
  if (!state.stack.length) return;
  if (state.standalone) closeSidePanel();
  else change('fullscreen', { stack: state.stack, fullscreen: !state.fullscreen });
}

export function backSidePanel(): void {
  if (!state.stack.length) return;
  const { stack, fullscreen, standalone } = state;
  const next = stack.length > 1 ? { stack: stack.slice(0, -1), fullscreen, standalone }
    : fullscreen && !standalone ? { stack, fullscreen: false } : EMPTY_DETAIL;
  change('back', next);
}

export function closeSidePanel(): void {
  if (state.stack.length) change('close', EMPTY_DETAIL);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getSidePanelState(): SidePanelState {
  return state;
}

export function useSidePanelState(): SidePanelState {
  return useSyncExternalStore(subscribe, getSidePanelState, getSidePanelState);
}
