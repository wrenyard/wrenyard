import type { Nodes } from 'mdast'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmStrikethroughFromMarkdown } from 'mdast-util-gfm-strikethrough'
import { gfmStrikethrough } from 'micromark-extension-gfm-strikethrough'

export const TELEGRAM_TEXT_MAX = 4096
export interface TelegramTextPart { html: string; plain: string }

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

export function telegramTextParts(markdown: string): TelegramTextPart[] {
  const root = fromMarkdown(markdown, {
    extensions: [gfmStrikethrough({ singleTilde: false })], mdastExtensions: [gfmStrikethroughFromMarkdown()],
  })
  const definitions = new Map<string, string>()
  for (const node of root.children) if (node.type === 'definition') definitions.set(node.identifier, node.url)

  function render(node: Nodes, limit: number, depth = 0): TelegramTextPart[] {
    let tag = ''
    let url = ''
    switch (node.type) {
      case 'heading': case 'strong': tag = 'b'; break
      case 'emphasis': tag = 'i'; break
      case 'delete': tag = 's'; break
      case 'blockquote': tag = 'blockquote'; break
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
      case 'break': return textParts('\n', limit)
      case 'thematicBreak': return textParts('───', limit)
      case 'definition': return []
      case 'image': return textParts(node.alt || node.url, limit)
      case 'imageReference': return textParts(node.alt || definitions.get(node.identifier) || '', limit)
    }
    let open = tag === 'a' ? `<a href="${escapeHtml(url)}">` : tag ? `<${tag}>` : ''
    let close = tag ? `</${tag}>` : ''
    if (node.type === 'code' && node.lang && /^[\w+-]+$/u.test(node.lang)) {
      open += `<code class="language-${node.lang}">`
      close = `</code>${close}`
    }
    // A very long URL or language name must leave room for at least one escaped character.
    if (open.length + close.length + 6 > limit) open = close = ''
    const room = limit - open.length - close.length
    const parts: TelegramTextPart[] = []
    if ('children' in node) {
      const block = ['root', 'blockquote', 'list', 'listItem'].includes(node.type)
      let previousLine = 0
      for (const [index, child] of node.children.entries()) {
        const children = render(child, room, depth + Number(node.type === 'list'))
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
    for (const part of parts) {
      part.html = open + part.html + close
      if (open && url && url !== part.plain) part.plain += ` (${url})`
    }
    return parts
  }

  const parts = render(root, TELEGRAM_TEXT_MAX).filter(part => part.plain.trim())
  // A message that consists solely of a link definition has no visible Markdown nodes.
  return parts.length || !markdown.trim() ? parts : textParts(markdown, TELEGRAM_TEXT_MAX)
}
