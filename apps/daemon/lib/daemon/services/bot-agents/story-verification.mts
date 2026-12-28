/** One completed execution ticket whose linked acceptance criteria the project channel Bot has to check. */
export interface StoryAcVerification {
  storyKey: string
  taskKey: string
  /** The history entry of the completion. A later completion of the same ticket is a new check. */
  completionId: string
  criteria: readonly string[]
  /** The channel thread that already discusses the Story, when any. */
  threadRootId?: string
}

/** Shared by the fixed project prompt and the automatic check, so both name the same exceptions. */
const NO_REVIEWER_POLICY = 'Never start agent (the background read-only Reviewer) to read the codebase or rerun tests in order to check acceptance criteria or to close a Story or Epic. The only exceptions are ticket panel evidence that is clearly missing or contradictory so that no judgment is possible, or a user who explicitly asks you to check the code repository.'

/** Part of the fixed prompt of every project channel Bot. */
export const PLANNING_OWNER_POLICY = [
  'You own every Epic and Story of this project. Read everything the ticket panel shows with ticket_show, ticket_changes, ticket_diff, ticket_attachments_list, ticket_attachments_view and ticket_chat_read. Mark Story and execution ACs with ticket_ac_mark. Use ticket_start to plan a backlog Story, never to plan an Epic. Use ticket_close to complete or cancel planning work (Epic closure requires human confirmation).',
  'When you assess Story progress, check acceptance criteria or decide whether a Story or Epic can close, judge only from the ticket panel: acceptance criteria, child ticket status and delivery summaries, changes and diff, evidence with its images and video frames, and the conclusions of execution ticket discussions. Then act on the ticket status directly.',
  NO_REVIEWER_POLICY,
].join(' ')

export function storyAcWakeKey({ storyKey, taskKey, completionId }: StoryAcVerification): string {
  return `story.ac_verify:${storyKey}:${taskKey}:${completionId}`
}

export function storyAcPrompt({ storyKey, taskKey, criteria }: StoryAcVerification): string {
  return [
    `[story.ac_verify] Execution ticket ${taskKey} is done. Check the acceptance criteria it is linked to on Story ${storyKey}: ${criteria.join(', ')}.`,
    'Judge from the ticket panel only: ticket_show for the Story and its execution tickets, ticket_changes or ticket_diff, ticket_attachments_list with the execution ticket key and ticket_attachments_view with that key and a returned id, and ticket_chat_read for the discussion conclusions.',
    'Call ticket_ac_mark with status passed and a concise note only when every non-cancelled execution ticket linked to that criterion is done and the delivery summary and evidence prove its expected Then result. Otherwise keep it pending.',
    NO_REVIEWER_POLICY,
    'In this turn only verify criteria and call ticket_ac_mark. The system automatically closes the Story when all conditions are met. It never automatically closes an Epic. Do not manually close, edit or cancel the Story. Change nothing when the Story is no longer in progress.',
    'This verification runs silently in the background. Record routine passed marks with ticket_ac_mark and leave criteria pending when evidence is insufficient without posting to the project channel; do not call message to report routine verification results. Call message with a decision card (including ticketKey) only when a human decision is genuinely required.',
  ].join('\n')
}
