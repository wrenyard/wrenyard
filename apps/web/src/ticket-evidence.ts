import { verifiedTicketArtifacts } from '@wrenyard/protocol/common';
import type { EvidenceCardPayload } from '@wrenyard/protocol/channel';
import type { WorkspaceResult } from './workspace-bridge';

type Ticket = WorkspaceResult<'ticket.evidence'>;
export type TicketArtifact = NonNullable<Ticket['meta']>['acceptance_evidence'][number];

export async function ticketArtifacts(ticket: Pick<Ticket, 'key' | 'meta'>, readTodo: (id: string) => Promise<WorkspaceResult<'ticket.runtime.get'>>): Promise<TicketArtifact[]> {
  return verifiedTicketArtifacts(ticket, readTodo);
}

export function ticketPreviewUrl(key: string, artifact: { sha256: string }) {
  return `/api/evidence/${key}/${artifact.sha256}`;
}

/** Resolve earlier evidence-card links without rewriting the stored cards. */
export function webEvidenceUrl(uri: string) {
  return uri.replace(/^ticket-preview:\/\/evidence\/\d+\//, '/api/evidence/');
}

export function ticketEvidenceCard(ticket: { key: string; title: string }, artifacts: TicketArtifact[]): EvidenceCardPayload {
  return { kind: 'evidence', ticketKey: ticket.key, summary: ticket.title, artifacts: artifacts.map(artifact => ({
    mediaType: artifact.kind === 'video' ? 'video' : 'image', uri: ticketPreviewUrl(ticket.key, artifact),
  })) };
}
