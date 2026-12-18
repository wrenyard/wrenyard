import { TicketError, type TicketType } from './types.mts'

// A filename after a directory separator distinguishes source paths from terms like CI/CD.
const filePath = /[/\\][\p{L}\p{N}_.-]+\.[a-z][a-z0-9]{0,9}\b/iu
const explicitPath = /(?:^|[\s`(（])(?:\.{1,2}\/|~\/|[a-z]:\\|\/(?:usr|etc|var|home|Users|tmp)\/)[^\s`]+/i
const specId = String.raw`(?:[A-Z]+[-_]?)?\d+[a-z]\b|[A-Z]+[-_]\d+\b`
const idSequence = new RegExp(`(?:${specId})\\s*(?:\\.{2,}|[~～/、,+，→–—-])\\s*(?:${specId})`)
const numberedRun = /(?:^|[\s（(：:])1(?:\.(?!\d)|[)）、]).*?2(?:\.(?!\d)|[)）、]).*?3(?:\.(?!\d)|[)）、])|①.*②.*③/

export function checkTicketTitle(title: string): void {
  const text = title.replace(/https?:\/\/[^\s`<>，。]+/gi, '')
  if (filePath.test(text) || explicitPath.test(text)) {
    throw new TicketError('invalid_argument', '标题请概括用户需要的结果，将文件路径移到规格文档字段。')
  }
  if (idSequence.test(text) || numberedRun.test(text)) {
    throw new TicketError('invalid_argument', '标题请概括共同的用户目标，将编号和分项移到验收测试。')
  }
}

const SENTENCE_END = /[。！？；;!?\n]/
/** The longest placeholder title a ticket keeps until a channel Bot writes a real one. */
export const PLACEHOLDER_TITLE_MAX_LENGTH = 48

/**
 * The title a ticket shows until its details are completed: the first sentence of the person's own words.
 * It is derived text, so the authoring rules that reject paths and numbered runs do not apply to it.
 */
export function placeholderTitle(humanInput: string): string {
  const line = humanInput.split(/\r?\n/).map(part => part.trim()).find(Boolean) ?? ''
  const end = line.search(SENTENCE_END)
  const sentence = (end < 0 ? line : line.slice(0, end)).replace(/\s+/g, ' ').trim()
  const clipped = Array.from(sentence).slice(0, PLACEHOLDER_TITLE_MAX_LENGTH).join('').trim()
  return clipped || '待补充标题'
}

/** A person's own words are stored verbatim: plain text only, and never empty. */
export function checkHumanInput(humanInput: string): string {
  if (!humanInput.trim()) throw new TicketError('invalid_argument', '请填写人的原话。')
  return humanInput
}

const specDirective = /^(?:按(?:照)?|根据|依照)\s*(?:规格(?:文档)?|spec)\s*[:：]?\s*|^implement\s+(?:according to|per)\s+(?:the\s+)?spec\s*[:：]?\s*/i
const criteriaLabel = /^(?:验收(?:标准|条件|场景)?|完成(?:标准|条件)|预期结果|acceptance(?: criteria| tests?)?|definition of done|expected (?:results?|outcomes?))\s*(?:[:：]\s*|$)/i

function hasCriteria(body: string): boolean {
  const lines = body.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  let criteriaDepth = 0
  return lines.some(line => {
    const heading = /^(#{1,6})\s+/.exec(line)
    if (heading && heading[1].length <= criteriaDepth) criteriaDepth = 0
    const text = line.replace(/^(?:#{1,6}\s+|[-*+]\s+)/, '').replace(/\*\*|__/g, '')
    const label = criteriaLabel.exec(text)
    if (label) criteriaDepth = heading?.[1].length ?? 6
    if (heading && !label) return false
    const content = label ? text.slice(label[0].length) : text
    return (criteriaDepth > 0 && /[\p{L}\p{N}]/u.test(content)) || /^[-*+]\s+\[[ x]\]\s+\S/i.test(line)
  }) || /\bwhen\b[^]*?\bthen\s+\S/i.test(body) || /(?:^|\n)\s*(?:[-*+]\s+)?当[^。\n]+时[，,]\s*(?:应|则|可|能|系统会)\S*/.test(body)
}

export function checkDescriptionExpansion(previous: string, next: string): void {
  const original = previous.trimEnd()
  const length = Array.from(next).length
  if (length > 2000 || (original && next.startsWith(original) && length * 10 > Array.from(previous).length * 13)) {
    throw new TicketError('description_append_forbidden', '描述只写需求。请用 Thread 评论（ticket.comment）记录分析、返工说明或验收结论。')
  }
}

export function checkTicketDescription(description: string, type: TicketType): void {
  const body = description.trim()
  if (!body) return
  const first = body.split(/\r?\n/, 1)[0]
  const directive = specDirective.exec(first)
  const reference = directive && first.slice(directive[0].length).split(/[\s，,；;。]/, 1)[0]
  if (reference && filePath.test(reference) && /实现|完成|implement/i.test(first)) {
    throw new TicketError('invalid_argument', '正文请说明用户问题和可观察的结果，将实现路径和编号放入规格文档与验收测试字段。')
  }
  if (type === 'story' && !hasCriteria(body)) {
    throw new TicketError('invalid_argument', '请为 Story 补充验收标准，写出至少一个可观察的完成结果。')
  }
}
