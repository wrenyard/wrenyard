export function isCommitHistoryMedia(uri: string): boolean {
  return /(?:^|[/\\_. -])(?:(?:git[-_ ]?(?:log|history)|commit[-_ ]?(?:log|history))(?:[/\\_. -]|$)|acceptance-\d+\.png$)/i.test(uri);
}

export function isReviewMedia(uri: string): boolean {
  return /\.(?:png|jpe?g|webp|mp4|webm)$/i.test(uri) && !isCommitHistoryMedia(uri);
}

/** A delivered ticket owns its evidence. Pending evidence belongs to the verified candidate commit. */
export async function verifiedTicketArtifacts<T>(
  ticket: { key: string; meta?: { acceptance_evidence: T[]; todo_id: string | null; candidate_commit: string | null } | null },
  readTodo: (id: string) => Promise<{ ticket_key: string | null; verified_commit?: string | null; verified_evidence?: T[] }>,
): Promise<T[]> {
  const meta = ticket.meta;
  const delivered = meta?.acceptance_evidence ?? [];
  if (delivered.length || !meta?.todo_id || !meta.candidate_commit) return delivered;
  const todo = await readTodo(meta.todo_id);
  return todo.ticket_key === ticket.key && todo.verified_commit === meta.candidate_commit ? todo.verified_evidence ?? [] : [];
}
