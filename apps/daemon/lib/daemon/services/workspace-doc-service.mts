/**
 * Workspace doc service — daemon-owned document authority for workspace.doc.* methods.
 *
 * Documents are addressed by project, kind and logical name, or by the fixed
 * project document ID `AGENTS.md`. The resolver confines both identities to
 * their canonical workspace locations. An ordinary document is first sought in
 * the root library `docs/<kind>/<date>/<slug>.md`, where the frontmatter
 * `projects` names the owning projects, then in the transitional
 * `projects/<project>/docs/<kind>/<name>.md`. New documents are only written to
 * the root library, under today's date, with the project in their frontmatter.
 */

import { isPortablePathSegment } from '@wrenyard/paths'
import { contentVersion, headerField } from './document-history.mts'
import type { DocumentAuthority, DocumentCommitContext } from './document-authority.mts'
import { lstat, mkdir, realpath } from 'node:fs/promises'
import { hostname } from 'node:os'
import { isAbsolute, relative, resolve, sep } from 'node:path'
import { isMap, isScalar, isSeq, parseDocument, type Document } from 'yaml'
import { discoverProjectsAsync, resolveHostPath } from '../../core/project/loader.mts'
import { canonicalizeNearestExisting, directoryEntries, isMissing, readRegularText } from '../../core/workspace/file-io.mts'
import { DOC_KIND_DIRECTORIES, isCalendarDate, parseDatedSlug } from '../../core/workspace/doc-paths.mts'
import { parseMarkdownFrontmatter } from '../../core/workspace/frontmatter.mts'
import type {
  WorkspaceDocListParams, WorkspaceDocListResult,
  WorkspaceDocReadParams, WorkspaceDocReadResult,
  WorkspaceDocCreateParams, WorkspaceDocCreateResult,
  WorkspaceDocUpdateParams, WorkspaceDocUpdateResult,
  WorkspaceDocEditParams,
  WorkspaceDocDeleteParams, WorkspaceDocDeleteResult,
  WorkspaceDocKind,
} from '../../protocol/methods/workspace-doc.mts'

const MARKDOWN_EXT = '.md'

/** New document names are created from a short lowercase slug. */
const CREATE_SLUG_RE = /^[a-z0-9][a-z0-9-]*$/u

/** A logical name that starts like `YYYY-MM-DD-` must carry a real calendar date. */
const DATED_NAME = /^\d{4}-\d{2}-\d{2}-/u

/** Header labels read for the `status` field, as the existing parsing does. */
const STATUS_LABELS = ['状态', 'status'] as const

/** Header labels read for the `updated` field, as the existing parsing does. */
const UPDATED_LABELS = ['更新', '更新时间', 'updated', 'update'] as const

type WorkspaceDocEntry = WorkspaceDocListResult['documents'][number]

/** Where an ordinary document lives. A root library document keeps its project in the frontmatter. */
interface DocumentLocation {
  absolute: string
  content: string
  root: boolean
}

/** Structured failure for document operations, carrying a specific code. */
export class WorkspaceDocError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'WorkspaceDocError'
    this.code = code
  }
}

export class WorkspaceDocService {
  private workspaceRoot: string
  private rootReady?: Promise<void>

  constructor(workspaceRoot: string, private readonly commits: Pick<DocumentAuthority, 'commitDocument'>) {
    this.workspaceRoot = resolve(workspaceRoot)
  }

  private ensureRoot(): Promise<void> {
    return this.rootReady ??= mkdir(this.workspaceRoot, { recursive: true }).then(async () => {
      this.workspaceRoot = await realpath(this.workspaceRoot)
    }).catch(error => {
      this.rootReady = undefined
      throw error
    })
  }

  /**
   * The documents of one project: the root library documents whose
   * frontmatter `projects` includes the project exactly, merged with the
   * transitional project directory. A root document wins over a transitional
   * document of the same logical name. Every entry carries its actual
   * workspace-relative `path`.
   */
  async listDocuments(params: WorkspaceDocListParams): Promise<WorkspaceDocListResult> {
    const { project } = params
    await this.assertKnownProject(project)
    const kinds: WorkspaceDocKind[] = params.kind === undefined
      ? (Object.keys(DOC_KIND_DIRECTORIES) as WorkspaceDocKind[])
      : [params.kind]
    kinds.forEach(kind => this.kindDirectory(kind))
    const documents = new Map<string, WorkspaceDocEntry>()
    for (const kind of kinds) {
      for (const entry of await this.rootDocuments(project, kind)) {
        documents.set(`${kind}/${entry.name}`, entry)
      }
      for (const entry of await this.legacyDocuments(project, kind)) {
        const key = `${kind}/${entry.name}`
        if (!documents.has(key)) documents.set(key, entry)
      }
    }
    const list = [...documents.values()]
    list.sort((a, b) => (a.kind === b.kind ? a.name.localeCompare(b.name) : a.kind.localeCompare(b.kind)))
    return { documents: list }
  }

  async readDocument(params: WorkspaceDocReadParams): Promise<WorkspaceDocReadResult> {
    const { name, identity, content } = await this.resolveDocumentTarget(params)
    return { ...identity, title: documentTitle(name, content), content, version: contentVersion(content) }
  }

  /**
   * A new document always lands in `docs/<kind>/<today>/<slug>.md`. Its
   * frontmatter declares the project: added when the text has none, otherwise
   * the project joins the existing `projects` and every other key survives.
   */
  async createDocument(params: WorkspaceDocCreateParams, context?: DocumentCommitContext): Promise<WorkspaceDocCreateResult> {
    const { project, kind, name, content } = params
    if (!CREATE_SLUG_RE.test(name) || !isPortablePathSegment(name)) {
      throw new WorkspaceDocError('bad_name', `New document name must be a non-reserved lowercase slug: ${name}`)
    }
    await this.assertKnownProject(project)
    const kindDir = this.kindDirectory(kind)
    const date = todayLocalDate()
    const fullName = `${date}-${name}`
    const root = resolve(this.workspaceRoot, 'docs', kindDir, date, `${name}.md`)
    await this.assertCanonicalLocation(root, ['docs', kindDir, date], 1)
    // A transitional document of the same logical name would be hidden behind the new one.
    const legacy = resolve(this.workspaceRoot, 'projects', ...project.split('/'), 'docs', kindDir, `${fullName}.md`)
    if (await pathExists(root) || await pathExists(legacy)) {
      throw new WorkspaceDocError('exists', `Document already exists: ${fullName}`)
    }
    const document = withProject(content, project)
    await this.commit(root, documentTitle(fullName, document), null, document, context)
    return {
      project,
      kind,
      name: fullName,
      title: documentTitle(fullName, document),
      change: 'created',
      version: contentVersion(document),
    }
  }

  async updateDocument(params: WorkspaceDocUpdateParams, context?: DocumentCommitContext): Promise<WorkspaceDocUpdateResult> {
    const { content, base_version } = params
    const { absolute, name, identity, root, content: currentContent } = await this.resolveDocumentTarget(params)
    if (contentVersion(currentContent) !== base_version) {
      throw new WorkspaceDocError('conflict', `Document changed since it was read: ${name}`)
    }
    if (root) this.assertKeepsProject(content, identity.project, name)
    await this.commit(absolute, documentTitle(name, content), currentContent, content, context)
    return { ...identity, title: documentTitle(name, content), change: 'updated', version: contentVersion(content) }
  }

  async editDocument(params: WorkspaceDocEditParams, context?: DocumentCommitContext): Promise<WorkspaceDocUpdateResult> {
    const { edits, base_version } = params
    const { absolute, name, identity, root, content: currentContent } = await this.resolveDocumentTarget(params)
    if (identity.id !== undefined && (base_version === undefined || base_version === '' || edits.length === 0 || edits.some((edit) => edit.old === ''))) {
      throw new WorkspaceDocError('bad_edit', 'AGENTS.md edits require nonempty edits, old text and base_version')
    }
    if (!base_version || contentVersion(currentContent) !== base_version) {
      throw new WorkspaceDocError('conflict', `Document changed since it was read: ${name}`)
    }
    let content = currentContent
    edits.forEach((edit, index) => {
      const occurrences = countOccurrences(content, edit.old)
      if (occurrences === 0) {
        throw new WorkspaceDocError('not_found', `Edit ${index}: the text to replace was not found in ${name}`)
      }
      if (occurrences > 1) {
        throw new WorkspaceDocError('not_unique', `Edit ${index}: the text to replace occurs more than once in ${name}`)
      }
      // Replace literally: a function replacement avoids `$` replacement
      // semantics, so `$&`, `$1`, `$$`, etc. in `new` are written verbatim.
      content = content.replace(edit.old, () => edit.new)
    })
    if (root) this.assertKeepsProject(content, identity.project, name)
    await this.commit(absolute, documentTitle(name, content), currentContent, content, context)
    return { ...identity, title: documentTitle(name, content), change: 'updated', version: contentVersion(content) }
  }

  private commit(absolute: string, title: string, before: string | null, content: string | null, context?: DocumentCommitContext): Promise<void> {
    return this.commits.commitDocument({ path: this.workspacePath(absolute), title, before, content, context })
  }

  /**
   * The single target resolver shared by read, update and edit. A target is
   * either the ordinary { project, kind, name } identity, located in the root
   * library first and the transitional directory next, or the fixed
   * { project, id: 'AGENTS.md' } identity; the two shapes are exclusive and
   * mixing them is refused. The fixed identity resolves only an existing
   * registered project's canonical `projects/<project>/AGENTS.md`, never a
   * checkout or workspace-root instruction file, and never creates it.
   */
  private async resolveDocumentTarget(params: WorkspaceDocReadParams): Promise<DocumentLocation & { name: string; identity: WorkspaceDocReadParams }> {
    if (params.id !== undefined) {
      if (params.id !== 'AGENTS.md' || params.kind !== undefined || params.name !== undefined) {
        throw new WorkspaceDocError('bad_target', 'A document target must be either id AGENTS.md or kind and name')
      }
      const { project } = params
      if (
        typeof project !== 'string'
        || project === ''
        || project.split('/').some((part) => part === '' || part === '.' || part === '..')
        || project.includes('\\')
        || project.includes(':')
        || project.includes('\0')
      ) {
        throw new WorkspaceDocError('bad_project', 'Project identity is not valid')
      }
      await this.assertKnownProject(project)
      const absolute = resolve(this.workspaceRoot, 'projects', ...project.split('/'), 'AGENTS.md')
      try {
        await this.assertCanonicalLocation(absolute, ['projects', ...project.split('/'), 'AGENTS.md'], 0)
      } catch (error) {
        // A filesystem failure while canonicalizing the fixed target is
        // reported as a logical error; an existing WorkspaceDocError is kept.
        if (error instanceof WorkspaceDocError) throw error
        throw new WorkspaceDocError('file_error', 'Document target could not be resolved')
      }
      const content = await this.readDocumentFile(absolute, 'AGENTS.md')
      if (content === null) throw new WorkspaceDocError('missing', 'Document not found: AGENTS.md')
      return { absolute, content, root: false, name: 'AGENTS.md', identity: { project, id: 'AGENTS.md' } }
    }
    if (params.kind === undefined || params.name === undefined) {
      throw new WorkspaceDocError('bad_target', 'A document target must be either id AGENTS.md or kind and name')
    }
    const location = await this.locateDocument(params.project, params.kind, params.name)
    return { ...location, name: params.name, identity: { project: params.project, kind: params.kind, name: params.name } }
  }

  async deleteDocument(params: WorkspaceDocDeleteParams, context?: DocumentCommitContext): Promise<WorkspaceDocDeleteResult> {
    const { project, kind, name, base_version } = params
    const { absolute, content: currentContent } = await this.locateDocument(project, kind, name)
    if (contentVersion(currentContent) !== base_version) {
      throw new WorkspaceDocError('conflict', `Document changed since it was read: ${name}`)
    }
    // Remove exactly the one document; no parent is removed.
    await this.commit(absolute, documentTitle(name, currentContent), currentContent, null, context)
    return { project, kind, name, change: 'deleted', version: base_version }
  }

  /**
   * The single authority for ordinary document resolution. The project is
   * looked up by exact name in the registered projects; the kind must be one
   * of the mapped kinds; the name must be a single safe segment carrying a
   * real date when it starts like one. The root library document
   * `docs/<kindDir>/<date>/<slug>.md` is used when it exists and its
   * frontmatter `projects` includes the project; otherwise the transitional
   * `projects/<project>/docs/<kindDir>/<name>.md` is used when it exists.
   * Each candidate must stay inside its canonical location, so `..`, ancestor
   * symlink/junction escapes and unreadable frontmatter are refused with a
   * WorkspaceDocError whose code states the rule; a document found nowhere is
   * `missing`.
   */
  private async locateDocument(project: string, kind: WorkspaceDocKind, name: string): Promise<DocumentLocation> {
    await this.assertKnownProject(project)
    const kindDir = this.kindDirectory(kind)
    const dated = parseDatedSlug(name)
    if (
      name === ''
      || name.includes('/')
      || name.includes('\\')
      || name.includes(':')
      || name.includes('\0')
      || name.startsWith('.')
      || name.includes('..')
      || (DATED_NAME.test(name) && !dated)
    ) {
      throw new WorkspaceDocError('bad_name', `Document name is not a valid document name: ${name}`)
    }
    const projectSegments = project.split('/')
    if (dated) {
      const root = resolve(this.workspaceRoot, 'docs', kindDir, dated.date, `${dated.slug}.md`)
      await this.assertCanonicalLocation(root, ['docs', kindDir, dated.date], 1)
      const content = await this.readDocumentFile(root, name)
      if (content !== null) {
        const projects = declaredProjects(content)
        if (projects === null) {
          throw new WorkspaceDocError('bad_frontmatter', `Document frontmatter is not a readable YAML mapping: ${name}`)
        }
        if (projects.includes(project)) return { absolute: root, content, root: true }
      }
    }
    const legacy = resolve(this.workspaceRoot, 'projects', ...projectSegments, 'docs', kindDir, `${name}.md`)
    await this.assertCanonicalLocation(legacy, ['projects', ...projectSegments, 'docs', kindDir], 1)
    const content = await this.readDocumentFile(legacy, name)
    if (content !== null) return { absolute: legacy, content, root: false }
    throw new WorkspaceDocError('missing', `Document not found: ${project}/${kindDir}/${name}`)
  }

  /**
   * Root library documents of one kind whose frontmatter `projects` includes
   * `project`. Only real `YYYY-MM-DD` directories are read; a directory whose
   * real location escapes its canonical place, through its own symlink or an
   * ancestor's, is skipped with a warning instead of failing every project.
   */
  private async rootDocuments(project: string, kind: WorkspaceDocKind): Promise<WorkspaceDocEntry[]> {
    const kindDir = this.kindDirectory(kind)
    const kindRoot = resolve(this.workspaceRoot, 'docs', kindDir)
    const documents: WorkspaceDocEntry[] = []
    for await (const entry of directoryEntries(kindRoot)) {
      if ((!entry.isDirectory() && !entry.isSymbolicLink()) || !isCalendarDate(entry.name)) continue
      const directory = resolve(kindRoot, entry.name)
      try {
        await this.assertCanonicalLocation(directory, ['docs', kindDir, entry.name], 0)
      } catch (error) {
        if (!(error instanceof WorkspaceDocError)) throw error
        console.warn(`Skipping workspace document directory outside its canonical location: ${JSON.stringify(`docs/${kindDir}/${entry.name}`)}`)
        continue
      }
      for await (const file of directoryEntries(directory)) {
        if (!file.isFile() || !file.name.endsWith(MARKDOWN_EXT)) continue
        const content = await this.readDocumentFile(resolve(directory, file.name), file.name)
        if (content === null || !declaredProjects(content)?.includes(project)) continue
        documents.push(this.listEntry(project, kind, `${entry.name}-${file.name.slice(0, -MARKDOWN_EXT.length)}`, `docs/${kindDir}/${entry.name}/${file.name}`, content))
      }
    }
    return documents
  }

  /** Transitional documents of one kind under `projects/<project>/docs/<kindDir>/`. */
  private async legacyDocuments(project: string, kind: WorkspaceDocKind): Promise<WorkspaceDocEntry[]> {
    const kindDir = this.kindDirectory(kind)
    const projectSegments = project.split('/')
    const directory = resolve(this.workspaceRoot, 'projects', ...projectSegments, 'docs', kindDir)
    await this.assertCanonicalLocation(directory, ['projects', ...projectSegments, 'docs', kindDir], 0)
    const documents: WorkspaceDocEntry[] = []
    for await (const entry of directoryEntries(directory)) {
      if (!entry.isFile() || !entry.name.endsWith(MARKDOWN_EXT)) continue
      const path = `projects/${project}/docs/${kindDir}/${entry.name}`
      const content = await this.readDocumentFile(resolve(directory, entry.name), entry.name)
      if (content !== null) documents.push(this.listEntry(project, kind, entry.name.slice(0, -MARKDOWN_EXT.length), path, content))
    }
    return documents
  }

  private listEntry(project: string, kind: WorkspaceDocKind, name: string, path: string, content: string): WorkspaceDocEntry {
    const status = headerField(content, STATUS_LABELS)
    const updated = headerField(content, UPDATED_LABELS)
    return { project, kind, name, path, title: documentTitle(name, content), ...(status ? { status } : {}), ...(updated ? { updated } : {}) }
  }

  private async readDocumentFile(absolute: string, name: string): Promise<string | null> {
    try {
      return await readRegularText(absolute)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'not_a_file') {
        throw new WorkspaceDocError('not_a_file', `Document is not a regular document: ${name}`)
      }
      throw error
    }
  }

  /** A written root document must still declare the project it was reached through. */
  private assertKeepsProject(content: string, project: string, name: string): void {
    const projects = declaredProjects(content)
    if (projects === null || !projects.includes(project)) {
      throw new WorkspaceDocError('bad_frontmatter', `The document must keep ${project} in its frontmatter projects: ${name}`)
    }
  }

  private workspacePath(absolute: string): string {
    return relative(this.workspaceRoot, absolute).split(sep).join('/')
  }

  /** The directory of a known kind, or bad_kind. */
  private kindDirectory(kind: WorkspaceDocKind): string {
    const kindDir = DOC_KIND_DIRECTORIES[kind as WorkspaceDocKind] as string | undefined
    if (!kindDir) {
      throw new WorkspaceDocError(
        'bad_kind',
        `Document kind must be one of ${Object.keys(DOC_KIND_DIRECTORIES).join(', ')}: ${kind}`,
      )
    }
    return kindDir
  }

  /**
   * Refuse a path whose real location escapes its canonical document
   * location. `path` is canonicalized through its nearest existing ancestor
   * (so a not-yet-created document is checked through its existing parent),
   * then its location relative to the canonical workspace root must be the
   * `expected` segments followed by `extra` segment(s): the root library
   * `docs/<kindDir>[/<date>]`, the transitional `projects/<project>/docs/<kindDir>`
   * or `projects/<project>/AGENTS.md`. This catches ancestor symlink/junction
   * escapes a lexical resolve() misses and never accepts an escaped real
   * directory as an authorized root. Only a generic logical error is raised,
   * never a physical path.
   */
  private async assertCanonicalLocation(path: string, expected: string[], extra: number): Promise<void> {
    const realPath = await canonicalizeNearestExisting(path)
    const rel = relative(this.workspaceRoot, realPath)
    const segments = rel === '' ? [] : rel.split(sep)
    // Windows filesystems are case-insensitive, so compare segments
    // case-insensitively there; other platforms compare exactly.
    const caseInsensitive = process.platform === 'win32'
    const segmentMatches = (actual: string, want: string): boolean =>
      caseInsensitive ? actual.toLowerCase() === want.toLowerCase() : actual === want
    const contained = !isAbsolute(rel)
      && segments.length === expected.length + extra
      && segments[0] !== '..'
      && expected.every((segment, index) => segmentMatches(segments[index]!, segment))
    if (!contained) {
      throw new WorkspaceDocError('outside_workspace', 'Document resolves outside its canonical kind directory')
    }
  }

  /** Throw unknown_project unless the exact project name is registered. */
  private async assertKnownProject(project: string): Promise<void> {
    await this.ensureRoot()
    const node = (await discoverProjectsAsync(this.workspaceRoot)).get(project)
    if (!node || !resolveHostPath(node.config.hosts, hostname())) {
      throw new WorkspaceDocError('unknown_project', `Project is not registered: ${project}`)
    }
  }
}

// Module-level helpers (no instance state needed)

async function pathExists(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

/** The document title: the first '# ' heading after any frontmatter, or the name when absent. */
function documentTitle(name: string, content: string): string {
  const heading = /^# (.+)$/m.exec(markdownBody(content))
  return heading ? heading[1].trim() : name
}

/** The Markdown after the YAML frontmatter, or the whole text when the frontmatter cannot be read. */
function markdownBody(content: string): string {
  try {
    return parseMarkdownFrontmatter(content).body
  } catch {
    return content
  }
}

/**
 * The frontmatter `projects` of a document: the project names it declares, an
 * empty list when it declares none in a readable form, or null when its YAML
 * frontmatter cannot be read as a mapping.
 */
function declaredProjects(content: string): string[] | null {
  let data: Record<string, unknown>
  try {
    data = parseMarkdownFrontmatter(content).data
  } catch {
    return null
  }
  const projects: unknown = data.projects
  return Array.isArray(projects) && projects.every(item => typeof item === 'string') ? projects : []
}

/**
 * The text of a new root document: `project` joins the frontmatter `projects`
 * and every other key, comment and the body survive. Text without frontmatter
 * gets a header of its own.
 */
function withProject(content: string, project: string): string {
  const opening = /^\uFEFF?---[ \t]*\r?\n/u.exec(content)
  if (!opening) return `---\nprojects: [${project}]\n---\n\n${content}`
  const rest = content.slice(opening[0].length)
  const closing = /^---[ \t]*(?:\r?\n|$)/mu.exec(rest)
  if (!closing) throw new WorkspaceDocError('bad_frontmatter', 'Document frontmatter must be a closed YAML mapping')
  const document = parseFrontmatterMapping(rest.slice(0, closing.index))
  const projects: unknown = document.get('projects', true)
  if (isSeq(projects)) {
    // Keep the existing node so its comments and style survive.
    if (!projects.items.some(item => isScalar(item) && item.value === project)) projects.add(project)
  } else {
    const declared = isScalar(projects) && typeof projects.value === 'string' ? [projects.value] : []
    document.set('projects', declared.includes(project) ? declared : [...declared, project])
  }
  return `---\n${document.toString().trimEnd()}\n---\n${rest.slice(closing.index + closing[0].length)}`
}

/** The YAML mapping of one frontmatter block; anything else is bad_frontmatter. */
function parseFrontmatterMapping(text: string): Document {
  let document: Document
  try {
    document = parseDocument(text)
  } catch {
    throw new WorkspaceDocError('bad_frontmatter', 'Document frontmatter must be a closed YAML mapping')
  }
  if (document.errors.length || (document.contents !== null && !isMap(document.contents))) {
    throw new WorkspaceDocError('bad_frontmatter', 'Document frontmatter must be a closed YAML mapping')
  }
  return document
}

/** Today's local date as YYYY-MM-DD. */
function todayLocalDate(): string {
  const now = new Date()
  const month = String(now.getMonth() + 1).padStart(2, '0')
  const day = String(now.getDate()).padStart(2, '0')
  return `${now.getFullYear()}-${month}-${day}`
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return haystack.length + 1
  let count = 0
  let index = haystack.indexOf(needle)
  while (index !== -1) {
    count += 1
    index = haystack.indexOf(needle, index + needle.length)
  }
  return count
}
