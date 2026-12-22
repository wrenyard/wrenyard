import { createElement } from 'react';
import type { WorkspaceBridge } from '../../../workspace-bridge';
import type { SidePanelTarget, SidePanelViewId } from '../../lib/side-panel';
import { ThreadView } from './DetailViews';
import { EvidencePreview } from '../../pages/tickets/EvidenceGallery';
import { TicketSessionInspector } from '../../pages/tickets/TicketSessionInspector';
import { TicketWorkbench } from '../../pages/tickets/TicketWorkbench';
import { TicketFilePreview } from '../../pages/tickets/TicketFilePreview';
import { TicketDiffView } from '../../pages/tickets/TicketDiffView';
import { TicketRecordPreview } from '../../pages/tickets/TicketRecordPreview';
import { TicketEvidenceDetail } from '../../pages/tickets/TicketEvidenceDetail';

export const SIDE_PANEL_TITLES = {
  transcript: 'Pi Transcript', thread: '讨论串', ticket: '单据工作台', evidence: '验收证据', 'ticket-evidence-detail': '验收条目详情', 'ticket-diff': '单据变更', 'ticket-file': '单据附件', 'ticket-record': '讨论串记录', 'work-decision': '频道决策',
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
  }
}
