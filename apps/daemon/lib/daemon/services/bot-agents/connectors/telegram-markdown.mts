import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough'
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough'

export const TELEGRAM_TEXT_MAX = 4096
export interface TelegramTextPart { html: string; plain: string }

/** Multi-line Markdown blockquotes with at least this many lines use `<blockquote expandable>`. */
const EXPANDABLE_BLOCKQUOTE_MIN_LINES = 4

function escapeHtml(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')
}

/** Keep a line together when possible. Measure escaped characters before appending so entities and surrogate pairs stay intact. */
function textParts(text: string, limit: number): TelegramTextPart[] {
  const html = escapeHtml(text)
  if (html.length <= limit) return text ? [{ html, plain: text }] : []
  const parts: TelegramTextPart[] = []
  let start = 0
  while (start < text.length) {
    let end = start
    let size = 0
    let line = start
    for (const char of text.slice(start, start + limit + 1)) {
      size += escapeHtml(char).length
      if (size > limit) break
      end += char.length
      if (char === '\n') line = end
    }
    if (end < text.length && line > start) end = line
    if (end === start) end += Array.from(text.slice(start))[0]?.length ?? 1
    const plain = text.slice(start, end)
    parts.push({ html: escapeHtml(plain), plain })
    start = end
  }
  return parts
}

/** Pack complete child nodes together. Each parent reserves its own tags before splitting its children. */
function append(parts: TelegramTextPart[], next: TelegramTextPart, limit: number): void {
  const last = parts.at(-1)
  if (last && last.html.length + next.html.length <= limit) {
    last.html += next.html
    last.plain += next.plain
  } else parts.push(next)
}

/** Approximate monospace column width for ASCII vs East Asian wide/fullwidth and pictographic characters. */
function displayWidth(text: string): number {
  let width = 0
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0
    const wide = (
      (code >= 0x1100 && code <= 0x115f) ||
      (code >= 0x2e80 && code <= 0xa4cf && code !== 0x303f) ||
      (code >= 0xac00 && code <= 0xd7a3) ||
      (code >= 0xf900 && code <= 0xfaff) ||
      (code >= 0xfe10 && code <= 0xfe19) ||
      (code >= 0xfe30 && code <= 0xfe6f) ||
      (code >= 0xff00 && code <= 0xff60) ||
      (code >= 0xffe0 && code <= 0xffe6) ||
      (code >= 0x1f300 && code <= 0x1faff) ||
      (code >= 0x20000 && code <= 0x3fffd)
    )
    width += wide ? 2 : 1
  }
  return width
}

type TableAlignment = 'left' | 'center' | 'right'

function splitTableRow(line: string): string[] | undefined {
  if (!line.includes('|')) return undefined
  let trimmed = line.trim()
  if (trimmed.startsWith('|')) trimmed = trimmed.slice(1)
  if (trimmed.endsWith('|') && !trimmed.endsWith('\\|')) trimmed = trimmed.slice(0, -1)
  const cells: string[] = []
  let current = ''
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (ch === '\\' && trimmed[i + 1] === '|') {
      current += '|'
      i++
    } else if (ch === '|') {
      cells.push(current.trim())
      current = ''
    } else {
      current += ch
    }
  }
  cells.push(current.trim())
  return cells.length ? cells : undefined
}

function parseTableAlignments(line: string, expectedCols: number): TableAlignment[] | undefined {
  const cells = splitTableRow(line)
  if (!cells || cells.length !== expectedCols) return undefined
  const alignments: TableAlignment[] = []
  for (const cell of cells) {
    if (!/^:?-{1,}:?$/u.test(cell)) return undefined
    const left = cell.startsWith(':')
    const right = cell.endsWith(':')
    alignments.push(left && right ? 'center' : right ? 'right' : 'left')
  }
  return alignments
}

function cleanTableCell(raw: string): string {
  return raw
    .replace(/!?\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replace(/`([^`]+)`|\*\*([^*]+)\*\*|__([^_]+)__|~~([^~]+)~~|\*([^*]+)\*|\b_([^_]+)_\b/gu, '$1$2$3$4$5$6')
    .replace(/\s+/gu, ' ')
    .trim()
}

function padCell(text: string, width: number, alignment: TableAlignment): string {
  const pad = Math.max(0, width - displayWidth(text))
  if (alignment === 'right') return ' '.repeat(pad) + text
  if (alignment === 'center') {
    const left = Math.floor(pad / 2)
    return ' '.repeat(left) + text + ' '.repeat(pad - left)
  }
  return text + ' '.repeat(pad)
}

function formatMonospaceTable(header: string[], alignments: TableAlignment[], rows: string[][]): string {
  const colCount = header.length
  const normalizedHeader = header.map(cleanTableCell)
  const normalizedRows = rows.map(row =>
    Array.from({ length: colCount }, (_, index) => cleanTableCell(row[index] ?? '')),
  )
  const widths = Array.from({ length: colCount }, (_, col) =>
    Math.max(3, displayWidth(normalizedHeader[col]!), ...normalizedRows.map(row => displayWidth(row[col]!))),
  )
  const lines = [
    normalizedHeader.map((cell, col) => padCell(cell, widths[col]!, alignments[col]!)).join(' | ').trimEnd(),
    widths.map(width => '-'.repeat(width)).join('-+-'),
    ...normalizedRows.map(row => row.map((cell, col) => padCell(cell, widths[col]!, alignments[col]!)).join(' | ').trimEnd()),
  ]
  return lines.join('\n')
}

type Segment =
  | { kind: 'markdown'; text: string }
  | { kind: 'table'; text: string }
  | { kind: 'details'; summary?: string; body: string }

/**
 * Split top-level Markdown into standard Markdown segments, GFM pipe tables (rendered as `<pre>`),
 * and `<details>` collapsible blocks (rendered as `<blockquote expandable>`), never inspecting inside fenced code blocks.
 */
function segmentMarkdown(markdown: string): Segment[] {
  const lines = markdown.split(/\r?\n/u)
  const segments: Segment[] = []
  let buffer: string[] = []
  let fenceChar = ''
  let fenceLen = 0

  const flushMarkdown = () => {
    if (!buffer.length) return
    const text = buffer.join('\n')
    if (text.trim()) segments.push({ kind: 'markdown', text })
    buffer = []
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/u.exec(line)
    if (fenceChar) {
      buffer.push(line)
      const closeMatch = new RegExp(`^ {0,3}${fenceChar}{${fenceLen},}[ \\t]*$`, 'u')
      if (closeMatch.test(line)) {
        fenceChar = ''
        fenceLen = 0
      }
      continue
    }
    if (fenceMatch) {
      fenceChar = fenceMatch[1]![0]!
      fenceLen = fenceMatch[1]!.length
      buffer.push(line)
      continue
    }

    // 1. Complete `<details>...</details>` collapsible block
    if (/^ {0,3}<details(?:\s[^>]*)?>/iu.test(line)) {
      let end = -1
      for (let j = i; j < lines.length; j++) {
        if (/<\/details>\s*$/iu.test(lines[j]!)) {
          end = j
          break
        }
      }
      if (end >= i) {
        flushMarkdown()
        const rawBlock = lines.slice(i, end + 1).join('\n')
        const inner = rawBlock
          .replace(/^ {0,3}<details(?:\s[^>]*)?>/iu, '')
          .replace(/<\/details>\s*$/iu, '')
        const summaryMatch = /^\s*<summary(?:\s[^>]*)?>([\s\S]*?)<\/summary>/iu.exec(inner)
        const summary = summaryMatch ? summaryMatch[1]!.replace(/\s+/gu, ' ').trim() : undefined
        const body = (summaryMatch ? inner.slice(summaryMatch[0].length) : inner).trim()
        segments.push({ kind: 'details', ...(summary ? { summary } : {}), body })
        i = end
        continue
      }
    }

    // 2. GFM pipe table: header row + delimiter row + 0 or more body rows
    if (i + 1 < lines.length) {
      const header = splitTableRow(line)
      const alignments = header ? parseTableAlignments(lines[i + 1]!, header.length) : undefined
      if (header && alignments) {
        flushMarkdown()
        const rows: string[][] = []
        let j = i + 2
        while (j < lines.length) {
          const next = lines[j]!
          if (!next.trim() || /^ {0,3}(?:`{3,}|~{3,}|<details(?:\s[^>]*)?>)/iu.test(next)) break
          const cells = splitTableRow(next)
          if (!cells) break
          rows.push(cells)
          j++
        }
        segments.push({ kind: 'table', text: formatMonospaceTable(header, alignments, rows) })
        i = j - 1
        continue
      }
    }

    buffer.push(line)
  }
  flushMarkdown()
  return segments
}

function renderMarkdownFragment(
  markdown: string,
  limit: number,
  definitions: Map<string, string>,
  insideBlockquote = false,
): TelegramTextPart[] {
  const root = fromMarkdown(markdown, {
    extensions: [gfmStrikethrough({ singleTilde: false })], mdastExtensions: [gfmStrikethroughFromMarkdown()],
  })
  for (const node of root.children) if (node.type === 'definition') definitions.set(node.identifier, node.url)

  function render(node: Nodes, max: number, depth = 0, inQuote = insideBlockquote): TelegramTextPart[] {
    let tag = ''
    let url = ''
    switch (node.type) {
      case 'heading': case 'strong': tag = 'b'; break
      case 'emphasis': tag = 'i'; break
      case 'delete': tag = 's'; break
      case 'blockquote': tag = inQuote ? '' : 'blockquote'; break
      case 'inlineCode': tag = 'code'; break
      case 'code': tag = 'pre'; break
      case 'link': case 'linkReference': {
        const href = node.type === 'link' ? node.url : definitions.get(node.identifier)
        if (href && /^(?:https?:\/\/|tg:\/\/|mailto:)/iu.test(href) && URL.canParse(href)) {
          tag = 'a'
          url = href
        }
        break
      }
      case 'break': return textParts('\n', max)
      case 'thematicBreak': return textParts('───', max)
      case 'definition': return []
      case 'image': return textParts(node.alt || node.url, max)
      case 'imageReference': return textParts(node.alt || definitions.get(node.identifier) || '', max)
    }
    const isBlockquote = tag === 'blockquote'
    // Reserve the expandable open tag width so long multi-line blockquotes stay within `max`.
    const maxOpenLen = isBlockquote ? '<blockquote expandable>'.length : tag === 'a' ? `<a href="${escapeHtml(url)}">`.length : tag ? `<${tag}>`.length : 0
    let open = tag === 'a' ? `<a href="${escapeHtml(url)}">` : tag ? `<${tag}>` : ''
    let close = tag ? `</${tag}>` : ''
    if (node.type === 'code' && node.lang && /^[\w+-]+$/u.test(node.lang)) {
      open += `<code class="language-${node.lang}">`
      close = `</code>${close}`
    }
    // A very long URL or language name must leave room for at least one escaped character.
    const reservedOpenLen = Math.max(open.length, maxOpenLen)
    if (reservedOpenLen + close.length + 6 > max) open = close = ''
    const room = max - (open ? reservedOpenLen : 0) - close.length
    const parts: TelegramTextPart[] = []
    if ('children' in node) {
      const block = ['root', 'blockquote', 'list', 'listItem'].includes(node.type)
      let previousLine = 0
      for (const [index, child] of node.children.entries()) {
        const children = render(child, room, depth + Number(node.type === 'list'), inQuote || isBlockquote)
        if (!children.length) continue
        if (block && parts.length) {
          const gap = (child.position?.start.line ?? 0) - previousLine
          const newline = gap > 1 ? '\n\n' : '\n'
          append(parts, { html: newline, plain: newline }, room)
        }
        if (node.type === 'list') {
          const marker = '  '.repeat(depth) + (node.ordered ? `${(node.start ?? 1) + index}. ` : '• ')
          for (const part of textParts(marker, room)) append(parts, part, room)
        }
        for (const part of children) append(parts, part, room)
        previousLine = child.position?.end.line ?? 0
      }
    } else if ('value' in node) {
      for (const part of textParts(node.value, room)) parts.push(part)
    }
    const expandable = isBlockquote && open !== '' &&
      parts.map(part => part.plain).join('').split('\n').length >= EXPANDABLE_BLOCKQUOTE_MIN_LINES
    const effectiveOpen = expandable ? '<blockquote expandable>' : open
    for (const part of parts) {
      part.html = effectiveOpen + part.html + close
      if (effectiveOpen && url && url !== part.plain) part.plain += ` (${url})`
    }
    return parts
  }

  return render(root, limit).filter(part => part.plain.trim())
}

function renderTableParts(tableText: string, limit: number): TelegramTextPart[] {
  const open = '<pre>'
  const close = '</pre>'
  const room = limit - open.length - close.length
  return textParts(tableText, room).map(part => ({ html: open + part.html + close, plain: part.plain }))
}

function renderDetailsParts(summary: string | undefined, body: string, limit: number, definitions: Map<string, string>): TelegramTextPart[] {
  const open = '<blockquote expandable>'
  const close = '</blockquote>'
  const room = limit - open.length - close.length
  const innerParts: TelegramTextPart[] = []
  if (summary) {
    const summaryOpen = '<b>'
    const summaryClose = '</b>'
    for (const part of textParts(summary, room - summaryOpen.length - summaryClose.length)) {
      append(innerParts, { html: summaryOpen + part.html + summaryClose, plain: part.plain }, room)
    }
  }
  if (body) {
    const bodyParts = renderMarkdownFragment(body, room, definitions, true)
    for (const [index, part] of bodyParts.entries()) {
      if (index === 0 && innerParts.length) append(innerParts, { html: '\n', plain: '\n' }, room)
      append(innerParts, part, room)
    }
  }
  return innerParts
    .filter(part => part.plain.trim())
    .map(part => ({ html: open + part.html + close, plain: part.plain }))
}

export function telegramTextParts(markdown: string): TelegramTextPart[] {
  if (!markdown.trim()) return []
  const segments = segmentMarkdown(markdown)
  const definitions = new Map<string, string>()
  // Pre-collect reference link definitions across all Markdown segments so tables or details blocks never break them.
  for (const segment of segments) {
    if (segment.kind !== 'markdown') continue
    const root = fromMarkdown(segment.text, {
      extensions: [gfmStrikethrough({ singleTilde: false })], mdastExtensions: [gfmStrikethroughFromMarkdown()],
    })
    for (const node of root.children) if (node.type === 'definition') definitions.set(node.identifier, node.url)
  }

  const parts: TelegramTextPart[] = []
  for (const segment of segments) {
    const rendered = segment.kind === 'table'
      ? renderTableParts(segment.text, TELEGRAM_TEXT_MAX)
      : segment.kind === 'details'
        ? renderDetailsParts(segment.summary, segment.body, TELEGRAM_TEXT_MAX, definitions)
        : renderMarkdownFragment(segment.text, TELEGRAM_TEXT_MAX, definitions)
    if (!rendered.length) continue
    for (const [index, part] of rendered.entries()) {
      if (index === 0 && parts.length) {
        const last = parts.at(-1)!
        if (last.html.length + 2 + part.html.length <= TELEGRAM_TEXT_MAX) {
          last.html += `\n\n${part.html}`
          last.plain += `\n\n${part.plain}`
          continue
        }
      }
      append(parts, part, TELEGRAM_TEXT_MAX)
    }
  }

  const visible = parts.filter(part => part.plain.trim())
  // A message that consists solely of a link definition has no visible Markdown nodes.
  return visible.length || !markdown.trim() ? visible : textParts(markdown, TELEGRAM_TEXT_MAX)
}
