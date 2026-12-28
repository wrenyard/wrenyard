import type { TicketSessionKind } from '@wrenyard/protocol/workspace';

/** Unified Chinese role display names (three aligned roles: 执行员 / 评审员 / 规划员). */
export const ROLE_LABELS = {
  worker: '执行员',
  reviewer: '评审员',
  planner: '规划员',
} as const;

/** Display label for a ticket session kind shown in the sessions list. */
export function sessionRoleLabel(kind: TicketSessionKind): string {
  switch (kind) {
    case 'manual': return '你';
    case 'reviewer': return ROLE_LABELS.reviewer;
    case 'story-bot': return 'Story Bot';
    case 'planner': return ROLE_LABELS.planner;
    case 'router-worker':
    case 'worker':
      return ROLE_LABELS.worker;
  }
}

/** Format an actor identifier (`worker`, `worker:id`, `reviewer`, `reviewer:id`, `planner`, `planner:id`) for display. */
export function actorRoleLabel(actor: string): string {
  const lower = actor.trim().toLowerCase();
  if (lower === 'worker' || lower.startsWith('worker:')) return ROLE_LABELS.worker;
  if (lower === 'reviewer' || lower.startsWith('reviewer:')) return ROLE_LABELS.reviewer;
  if (lower === 'planner' || lower.startsWith('planner:')) return ROLE_LABELS.planner;
  return actor;
}

/**
 * Normalize legacy or remote-daemon display strings containing English role names
 * (`Worker` / `Reviewer`) into the unified Chinese role names (`执行员` / `评审员`),
 * collapsing any stray space between the translated Chinese role and adjacent CJK text.
 */
export function normalizeRoleText(text: string): string {
  return text
    .replace(/(?<![A-Za-z0-9_-])Worker(?![A-Za-z0-9_-])/g, ROLE_LABELS.worker)
    .replace(/(?<![A-Za-z0-9_-])Reviewer(?![A-Za-z0-9_-])/g, ROLE_LABELS.reviewer)
    .replace(/([\u4e00-\u9fff]) +(执行员|评审员)/g, '$1$2')
    .replace(/(执行员|评审员) +([\u4e00-\u9fff])/g, '$1$2');
}
