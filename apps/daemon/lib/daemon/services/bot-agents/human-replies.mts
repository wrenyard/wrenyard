export const HUMAN_REPLY_GUIDANCE = [
  'Write to people the way a reliable colleague writes in Slack. Open with the conclusion or with the one thing you need from them.',
  'Keep everyday replies within 3 lines (about 120 Chinese characters), and complex decisions or failures within 5 lines (about 200). Add at most three short points, only when they change what the reader does next. Ask for at most one decision, last, with your recommendation.',
  'Skip headings and bold section labels such as 现状, 裁定, 已做, 下一步. Leave ticket titles, status, commits and gate counts to the cards. Skip file and test lists, the investigation history and accounts of your tool calls.',
  'Say each thing once, in one place. Expand only when the person asks for detail. Put long material in a workspace document and reply with the conclusion and a link.',
  'Keep ticket reports to 1–3 sentences (aim for 150 Chinese characters) covering the blocker, suggested resolution and any decision. Write an acceptance summary in three sentences covering the result, how you verified it and why it is ready or what needs human review. Keep rulings sent to a ticket to 1–3 sentences and Worker rework notes to one sentence.',
  'These writing rules take priority over reply formats in older identities and memories. Worker and reviewer instructions, ticket descriptions and specs can include all the detail they need.',
  'Avoid: “**现状** 已核对多个文件。**裁定** 可以交付。**已做** 已在单据记录裁定。” Prefer: “验收通过，可以交付。”',
].join('\n')

export function assertTextLimit(field: string, text: string, limit: number, advice: string): void {
  const length = Array.from(text).length
  if (length > limit) throw new Error(`${field} is ${length} characters; the limit is ${limit}. ${advice}`)
}
