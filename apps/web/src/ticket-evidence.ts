import type { EvidenceCardPayload } from '@wrenyard/protocol/channel';
import type { TicketDeliveryMeta, TicketFile } from '@wrenyard/protocol/workspace';
import type { WorkspaceResult } from './workspace-bridge';

export type EvidenceTicket = { key: string; meta: Pick<TicketDeliveryMeta, 'acceptance_evidence' | 'todo_id' | 'candidate_commit'> | null };
export type TicketArtifact = TicketDeliveryMeta['acceptance_evidence'][number];

export function attachmentEvidence({ attachments }: WorkspaceResult<'ticket.attachments.list'>) {
  const artifacts = attachments.toSorted((a, b) => a.added_at.localeCompare(b.added_at)).flatMap(({ kind, uri, mime, bytes, sha256, width, height }): TicketArtifact[] =>
    kind === 'evidence' && sha256 && bytes !== undefined
      ? [{ uri, bytes, sha256, width, height, kind: mime.startsWith('video/') ? 'video' : 'screenshot' }] : []);
  return { attachments, artifacts };
}

export function criterionMedia(files: TicketFile[], criterion: { id: string; evidence: string[] }) {
  const media = files.filter(file => file.mime.startsWith('image/') || file.mime.startsWith('video/'));
  const byId = new Map(media.map(file => [file.id, file]));
  const linked = criterion.evidence.map(id => byId.get(id)).filter(file => file !== undefined);
  return linked.length ? linked : media.filter(file => file.ac_id === criterion.id);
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
