import { isMap, parseDocument } from 'yaml'

/** Instruction snapshots require a list. Missing ownership stays distinct from malformed data. */
export function frontmatterProjects(value: unknown): string[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || !value.every(item => typeof item === 'string')) throw new Error('Expected projects to be a string array')
  return value
}

/** Split optional YAML frontmatter from a Markdown document. */
export function parseMarkdownFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const opening = /^\uFEFF?---[ \t]*\r?\n/u.exec(text)
  if (!opening) return { data: {}, body: text }

  const rest = text.slice(opening[0].length)
  const closing = /^---[ \t]*(?:\r?\n|$)/mu.exec(rest)
  if (!closing) throw new Error('Unclosed YAML frontmatter')

  const document = parseDocument(rest.slice(0, closing.index))
  if (document.errors.length) throw document.errors[0]!
  if (document.contents !== null && !isMap(document.contents)) throw new Error('YAML frontmatter must be a mapping')
  return { data: document.toJS() ?? {}, body: rest.slice(closing.index + closing[0].length) }
}
