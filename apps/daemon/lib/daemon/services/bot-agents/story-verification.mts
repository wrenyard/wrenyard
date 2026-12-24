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
  'You own every Epic and Story of this project. Read everything the ticket panel shows with ticket_show, ticket_changes, ticket_diff, ticket_evidence, evidence_view and ticket_chat_read. Mark acceptance criteria with ticket_story_ac_mark, and move or close Stories and Epics with ticket_transition and ticket_close.',
  'When you assess Story progress, check acceptance criteria or decide whether a Story or Epic can close, judge only from the ticket panel: acceptance criteria, child ticket status and delivery summaries, changes and diff, evidence with its images and video frames, and the conclusions of execution ticket discussions. Then act on the ticket status directly.',
  NO_REVIEWER_POLICY,
].join(' ')

export function storyAcWakeKey({ storyKey, taskKey, completionId }: StoryAcVerification): string {
  return `story.ac_verify:${storyKey}:${taskKey}:${completionId}`
}

export function storyAcPrompt({ storyKey, taskKey, criteria }: StoryAcVerification): string {
  return [
    `[story.ac_verify] Execution ticket ${taskKey} is done. Check the acceptance criteria it is linked to on Story ${storyKey}: ${criteria.join(', ')}.`,
    'Judge from the ticket panel only: ticket_show for the Story and its execution tickets, ticket_changes or ticket_diff, ticket_evidence with evidence_view, and ticket_chat_read for the discussion conclusions.',
    'Call ticket_story_ac_mark with status passed and a concise note only when every non-cancelled execution ticket linked to that criterion is done and the delivery summary and evidence prove its expected Then result. Otherwise keep it pending.',
    NO_REVIEWER_POLICY,
    'This automatic turn only checks acceptance criteria. Never close, cancel or edit the Story in this turn, even when every criterion has passed. Change nothing when the Story is no longer in progress.',
    'Reply with one sentence naming the criteria you marked and any that stay pending with the reason.',
  ].join('\n')
}
