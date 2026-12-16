import { stripVTControlCharacters } from 'node:util'
import { resolveWrenyardEvidenceDir } from '@wrenyard/paths'

const pathStart = String.raw`(?:file:(?:\/\/)?(?=[/\\])|[a-z]:[/\\]|\\\\|\/{1,2}(?=[^/\s]))`
const references = [
  String.raw`(["'\x60])(${pathStart}[^"'\x60<>\r\n]+)\1`,
  String.raw`<(${pathStart}[^<>\r\n]+)>`,
  String.raw`((?!file:)[a-z][\w+.-]*://[^\s"'\x60<>()[\]]+)`,
  String.raw`(${pathStart}(?:\\ |[^\s"'\x60<>()[\]{}|，。；、：）】])+)`,
]
const pathToken = new RegExp(String.raw`(?<![\p{ID_Continue}./\\-])(?:${references.join('|')})`, 'giu')

function relativeTo(path: string, root: string): string | undefined {
  const windows = /^[a-z]:\//i.test(root)
  const comparison = windows ? path.toLowerCase() : path
  const prefix = windows ? root.toLowerCase() : root
  if (comparison === prefix) return ''
  if (comparison.startsWith(`${prefix}/`)) return path.slice(root.length + 1)
  // macOS can report state and checkout paths with the /private prefix.
  if (path.startsWith('/private/') && !root.startsWith('/private/')) return relativeTo(path.slice('/private'.length), root)
  return undefined
}

/** Convert local paths in report text before it is published to a ticket or its channel. */
export function portableTicketText(text: string, worktree?: string): string
export function portableTicketText(text: string | undefined, worktree?: string): string | undefined
export function portableTicketText(text: string | undefined, worktree?: string): string | undefined {
  if (text === undefined) return undefined
  const root = resolveWrenyardEvidenceDir().replaceAll('\\', '/')
  const checkout = worktree?.replaceAll('\\', '/')
  return stripVTControlCharacters(text).replace(pathToken, (match, _quote, quoted, angle, url, token) => {
    if (url) return match
    const enclosed = quoted ?? angle
    const reference: string = enclosed ?? token
    const pathText = enclosed ?? reference.replace(/[.,;!?，。；、：]+$/, '')
    let path = pathText.replace(/^file:\/\/(?:localhost(?=\/))?/i, '').replace(/^file:/i, '')
    if (/^file:\/\/[^/]/i.test(pathText) && !/^file:\/\/localhost\//i.test(pathText)) return '[path]'
    try { path = decodeURI(path) } catch { /* Keep literal percent signs in filesystem paths. */ }
    path = path.replaceAll('\\ ', ' ').replaceAll('\\', '/').replace(/^\/(?=[a-z]:\/)/i, '')
    const evidence = relativeTo(path, root)
    const parts = evidence?.split('/')
    const relative = checkout === undefined ? undefined : relativeTo(path, checkout)
    let portable = '[path]'
    if (parts && parts.length > 1 && /^[A-Z][A-Z0-9]{1,9}-[1-9]\d*$/.test(parts[0]) &&
        parts.every(part => part && part !== '.' && part !== '..' && !/[:\p{Cc}]/u.test(part))) {
      portable = `state://evidence/${evidence}`
    } else if (relative !== undefined && !relative.split('/').includes('..')) {
      portable = relative ? `./${relative}` : '.'
    }
    return enclosed === undefined ? portable + reference.slice(pathText.length) : `${match[0]}${portable}${match.at(-1)}`
  })
}
