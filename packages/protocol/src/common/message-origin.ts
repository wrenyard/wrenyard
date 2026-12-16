/** Display metadata only. Missing origins on older messages default to the Web App. */
export type MessageOrigin =
  | { source: 'ui' }
  | { source: 'cli'; device: string }
  | { source: 'connector'; connector: string }

/** Older Bot ledgers included the model's wake tag in the user text. */
export function userMessageBody(text: string): string {
  return text.replace(/^\[wake:user\](?:\s|$)/u, '')
}
