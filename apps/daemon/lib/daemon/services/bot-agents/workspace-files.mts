import { isPortablePathSegment } from '@wrenyard/paths'
import { lstat, realpath } from 'node:fs/promises'
import { join, relative } from 'node:path'
import { SKIP_DIRS } from '../../../core/project/loader.mts'
import { DOC_KIND_DIRECTORIES } from '../../../core/workspace/doc-paths.mts'
import { canonicalizeNearestExisting, directoryEntries, isMissing, readRegularText } from '../../../core/workspace/file-io.mts'
import { frontmatterProjects, parseMarkdownFrontmatter } from '../../../core/workspace/frontmatter.mts'
import type { BotProjects } from './config.mts'
import { projectAllowed } from './tools.mts'

export type WorkspaceFileKind = 'project' | 'instructions' | 'docs'
export type WorkspaceFileAccess = { allowed: true; path: string } | { allowed: false; reason: string }
const denied = { allowed: false, reason: 'Workspace file access denied. Shared Markdown requires nonempty, authorized projects in YAML frontmatter.' } as const
const docDirectories = new Set<string>(Object.values(DOC_KIND_DIRECTORIES))

function fileKind(parts: string[], projects: BotProjects): WorkspaceFileKind | undefined {
  if (parts[0] === 'projects' && parts.length >= 3 && projectAllowed(projects, parts.slice(1, -1).join('/'))) return 'project'
  if (!parts.at(-1)?.endsWith('.md')) return
  if (parts[0] === 'instructions' && parts.length >= 2) return 'instructions'
  if (parts[0] === 'docs' && parts.length >= 3 && docDirectories.has(parts[1])) return 'docs'
}

function ownedMarkdown(text: string, projects: BotProjects): boolean {
  // Only native file access also accepts a single project ID.
  const declared = parseMarkdownFrontmatter(text).data.projects
  const ids = typeof declared === 'string' ? [declared] : frontmatterProjects(declared) ?? []
  return ids.length > 0 && ids.every(id => id.split('/').every(isPortablePathSegment) && projectAllowed(projects, id))
}

/** Walk real directory entries only. A grant for a child permits traversal of its ancestors, never their files. */
export async function listWorkspaceFiles(workspaceRoot: string, projects: BotProjects, { kind }: { kind?: WorkspaceFileKind } = {}): Promise<{ files: string[] }> {
  const root = await realpath(workspaceRoot)
  const files = new Set<string>()
  const roots = ['projects', 'instructions', 'docs'].filter(name => !kind || (name === 'projects' ? 'project' : name) === kind)
  async function walk(directory: string) {
    for await (const entry of directoryEntries(join(root, directory))) {
      if (!directory && !roots.includes(entry.name)) continue
      if (!isPortablePathSegment(entry.name)) continue
      const path = directory ? `${directory}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue
        if (directory === 'docs' && !docDirectories.has(entry.name)) continue
        if (path.startsWith('projects/') && projects !== '*') {
          const id = path.slice('projects/'.length)
          if (!projectAllowed(projects, id) && ![...projects].some(grant => grant.startsWith(`${id}/`))) continue
        }
        await walk(path)
        continue
      }
      if (!entry.isFile()) continue
      const category = fileKind(path.split('/'), projects)
      if (!category) continue
      try {
        const file = join(root, path)
        if (category === 'project') {
          if ((await lstat(file)).nlink !== 1) continue
        } else {
          const text = await readRegularText(file, { singleLink: true })
          if (text === null || !ownedMarkdown(text, projects)) continue
        }
        files.add(path)
      } catch {
        console.warn(`Skipping ${path}: unreadable file, invalid YAML frontmatter or invalid projects field`)
      }
    }
  }
  await walk('')
  return { files: [...files].sort() }
}

/** Check each component before descending. A dangling link also looks missing to realpath. */
async function workspaceTarget(root: string, parts: string[]) {
  const file = join(root, ...parts)
  let current = root
  let exists = true
  try {
    for (const part of parts) {
      current = join(current, part)
      const info = await lstat(current)
      if (current !== file && !info.isDirectory()) return
      if (current === file && (!info.isFile() || info.nlink !== 1)) return
    }
  } catch (error) {
    if (!isMissing(error)) throw error
    exists = false
  }
  if (relative(file, await canonicalizeNearestExisting(file)) !== '') return
  return { file, exists }
}

/** Pi edits address unique, non-overlapping spans of the original text. Never interpret replacement tokens. */
function previewEdit(text: string, input: Record<string, unknown>): string | undefined {
  if (input.edits !== undefined && ('oldText' in input || 'newText' in input)) return
  const edits = input.edits === undefined ? [input] : input.edits
  if (!Array.isArray(edits) || !edits.length) return
  // Pi removes the original BOM for matching and restores it before writing.
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''
  const original = text.slice(bom.length).replaceAll('\r\n', '\n')
  const spans = []
  for (const edit of edits) {
    if (typeof edit?.oldText !== 'string' || !edit.oldText || typeof edit.newText !== 'string') return
    const oldText = edit.oldText.replaceAll('\r\n', '\n')
    const start = original.indexOf(oldText)
    if (start < 0 || original.indexOf(oldText, start + 1) >= 0) return
    spans.push({ start, end: start + oldText.length, replacement: edit.newText.replaceAll('\r\n', '\n') })
  }
  let result = original
  let boundary = original.length
  for (const span of spans.sort((a, b) => b.start - a.start)) {
    if (span.end > boundary) return
    result = result.slice(0, span.start) + span.replacement + result.slice(span.end)
    boundary = span.start
  }
  return bom + result
}

/** Pass the live scope on each call and use the returned workspace-relative path for the native tool. */
export async function checkWorkspaceFileAccess(
  workspaceRoot: string, projects: BotProjects, tool: 'read' | 'edit' | 'write', input: Record<string, unknown>,
): Promise<WorkspaceFileAccess> {
  if (typeof input.path !== 'string') return denied
  const parts = input.path.split(/[\\/]+/u).filter(part => part !== '.')
  if (!parts.every(isPortablePathSegment)) return denied
  const kind = fileKind(parts, projects)
  if (!kind) return denied
  try {
    const target = await workspaceTarget(await realpath(workspaceRoot), parts)
    if (!target || (!target.exists && tool !== 'write')) return denied
    const allowed = { allowed: true, path: parts.join('/') } as const
    if (kind === 'project') return allowed
    if (tool === 'write' && (typeof input.content !== 'string' || !ownedMarkdown(input.content, projects))) return denied
    if (!target.exists) return allowed

    const text = await readRegularText(target.file, { singleLink: true })
    if (text === null || !ownedMarkdown(text, projects)) return denied
    if (tool === 'edit') {
      const next = previewEdit(text, input)
      if (next === undefined || !ownedMarkdown(next, projects)) return denied
    }
    return allowed
  } catch {
    return denied
  }
}
