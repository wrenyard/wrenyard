import { createElement } from 'react';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import { backSidePanel, closeSidePanel, pushSidePanel, type SidePanelTarget, type SidePanelViewId } from '../../lib/side-panel';
import { ThreadView } from './DetailViews';
import { EvidencePreview } from '../../pages/tickets/EvidenceGallery';
import { TicketSessionInspector } from '../../pages/tickets/TicketSessionInspector';
import { TicketWorkbench } from '../../pages/tickets/TicketWorkbench';
import { TicketFilePreview } from '../../pages/tickets/TicketFilePreview';
import { TicketDiffView } from '../../pages/tickets/TicketDiffView';
import { TicketRecordPreview } from '../../pages/tickets/TicketRecordPreview';
import { TicketEvidenceDetail } from '../../pages/tickets/TicketEvidenceDetail';
import { BotProfilePanel } from '../../pages/bots/BotProfilePanel';
import { ConnectorListContent } from '../../pages/bots/BotConnectorsListPage';
import { ConnectorEditorForm } from '../../pages/bots/BotConnectorEditorPage';
import { prefillBotDraft } from '../../pages/bots/BotComposer';
import { BotRoutinesListContent } from '../../pages/bots/BotRoutinesListPage';
import { BotRoutineDetailContent } from '../../pages/bots/BotRoutineDetailPage';
import { BotRoutineHistoryContent } from '../../pages/bots/BotRoutineHistoryPage';
import { routineCreateDraft, routineEditDraft, routineTitle } from '../../pages/bots/routine-shared';

export const SIDE_PANEL_TITLES = {
  transcript: 'Pi Transcript',
  thread: '讨论串',
  ticket: '单据工作台',
  evidence: '验收证据',
  'ticket-evidence-detail': '验收条目详情',
  'ticket-diff': '单据变更',
  'ticket-file': '单据附件',
  'ticket-record': '讨论串记录',
  'work-decision': '频道决策',
  'bot-profile': '机器人资料',
  'bot-connectors': '外部连接',
  'bot-connector-editor': '配置外部连接',
  'bot-routines': '例行任务',
  'bot-routine-detail': '例行任务详情',
  'bot-routine-history': '运行历史',
} satisfies Record<SidePanelViewId, string>;

export function renderPanelContent(target: SidePanelTarget, api: WorkspaceBridge, fileActions?: HTMLElement | null) {
  switch (target.view) {
    case 'transcript': return createElement(TicketSessionInspector, { ...target, api });
    case 'thread': return createElement(ThreadView, { ...target, api });
    case 'ticket': return createElement(TicketWorkbench, { ...target, api, target });
    case 'ticket-file': return createElement(TicketFilePreview, { ...target, api, fileActions });
    case 'ticket-diff': return createElement(TicketDiffView, { ...target, api, target });
    case 'ticket-record': return createElement(TicketRecordPreview, { ...target, api });
    case 'ticket-evidence-detail': return createElement(TicketEvidenceDetail, { ...target, api });
    case 'evidence': return createElement(EvidencePreview, { ...target, api });
    case 'bot-profile': return createElement(BotProfilePanel, {
      botId: target.botId,
      botName: target.botName,
      inSidePanel: true,
      generation: target.generation,
    });
    case 'bot-connectors': return createElement(
      'div',
      { 'data-page': 'bot-connectors-list', className: 'mx-auto flex w-full max-w-2xl flex-col gap-4 p-5' },
      createElement(ConnectorListContent, {
        botId: target.botId,
        onAdd: (initialPlatform) => pushSidePanel({
          view: 'bot-connector-editor',
          botId: target.botId,
          botName: target.botName,
          initialPlatform,
          generation: target.generation,
        }),
        onEdit: (connector) => pushSidePanel({
          view: 'bot-connector-editor',
          botId: target.botId,
          botName: target.botName,
          connector,
          generation: target.generation,
        }),
      }),
    );
    case 'bot-connector-editor': return createElement(
      'div',
      { 'data-page': 'bot-connector-editor', className: 'mx-auto flex w-full max-w-2xl flex-col gap-4 p-5' },
      createElement(ConnectorEditorForm, {
        botId: target.botId,
        connector: target.connector,
        initialPlatform: target.initialPlatform,
        onCancel: backSidePanel,
        onSaved: backSidePanel,
        onDeleted: backSidePanel,
      }),
    );
    case 'bot-routines': return createElement(
      'div',
      { 'data-page': 'bot-routines', className: 'mx-auto flex w-full max-w-2xl flex-col gap-4 p-5' },
      createElement(BotRoutinesListContent, {
        botId: target.botId,
        onSelectRoutine: (routine) => pushSidePanel({
          view: 'bot-routine-detail',
          botId: target.botId,
          routineId: routine.id,
          botName: target.botName,
          routineTitle: routineTitle(routine),
          generation: target.generation,
        }),
        onCreate: () => {
          closeSidePanel();
          prefillBotDraft(target.botId, routineCreateDraft(), { conflict: 'confirm' });
        },
      }),
    );
    case 'bot-routine-detail': return createElement(
      'div',
      { 'data-page': 'bot-routine-detail', className: 'mx-auto flex w-full max-w-2xl flex-col gap-4 p-5' },
      createElement(BotRoutineDetailContent, {
        botId: target.botId,
        routineId: target.routineId,
        onOpenHistory: (routine) => pushSidePanel({
          view: 'bot-routine-history',
          botId: target.botId,
          routineId: routine.id,
          botName: target.botName,
          routineTitle: routineTitle(routine),
          generation: target.generation,
        }),
        onEdit: (routine) => {
          closeSidePanel();
          prefillBotDraft(target.botId, routineEditDraft(routine), { conflict: 'confirm' });
        },
        onDeleted: backSidePanel,
        onBack: backSidePanel,
      }),
    );
    case 'bot-routine-history': return createElement(
      'div',
      { 'data-page': 'bot-routine-history', className: 'mx-auto flex w-full max-w-2xl flex-col gap-4 p-5' },
      createElement(BotRoutineHistoryContent, { routineId: target.routineId }),
    );
  }
}
