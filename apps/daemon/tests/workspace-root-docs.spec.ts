import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createJsonlPersistence } from '@wrenyard/session-jsonl'
import { currentFactPack } from '../lib/core/router/ticket-fact-sources.mts'
import { readTicketFile, ticketFiles } from '../lib/core/ticket/files.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import type { TicketView } from '../lib/core/ticket/types.mts'
import { resolveWorkspaceSpecPath } from '../lib/core/workspace/doc-paths.mts'
import { createDocumentAuthority } from '../lib/daemon/services/document-authority.mts'
import { WorkspaceDocService } from '../lib/daemon/services/workspace-doc-service.mts'
import type { WorkspaceDocReadParams } from '../lib/protocol/methods/workspace-doc.mts'

// Source: Workspace 2.0 spec, sections C1–C4. Documents live in the root
// library docs/<kind>/<date>/<slug>.md with the owning projects in their
// frontmatter; projects/<project>/docs stays readable during the migration.
let root: string, stateRoot: string
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-root-docs-')))
  stateRoot = join(root, 'state')
  vi.stubEnv('WRENYARD_STATE_HOME', stateRoot)
  for (const project of ['wrenyard', 'gol']) {
    write(`projects/${project}/${project}.fmproj`, JSON.stringify({ name: project, description: `Sample ${project}`, hosts: { [hostname()]: root } }))
  }
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
  rmSync(root, { recursive: true, force: true })
})

function write(path: string, text: string): string {
  const file = join(root, path)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, text)
  return file
}

function read(path: string): string { return readFileSync(join(root, path), 'utf8') }

function localDate(daysAgo = 0): string {
  const date = new Date(Date.now() - daysAgo * 86400000)
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`
}

function workspaceDocuments() {
  const persistence = createJsonlPersistence({ workspaceRoot: root, stateRoot })
  return new WorkspaceDocService(root, createDocumentAuthority({ workspaceRoot: root, stateRoot, persistence }))
}

function ticket(specPaths: string[]): TicketView {
  return TicketBoard.run(root, false, board => board.create({ title: 'Read the moved specification', project: 'wrenyard', spec_paths: specPaths }))
}

const refusals = { badName: { code: 'bad_name' }, outside: { code: 'outside_workspace' } }

describe('Listing project documents', () => {
  it('merges the root library documents that declare the project with the legacy directory, each with its actual path', async () => {
    write('docs/specs/2026-12-07/foo.md', '---\nprojects: [wrenyard, gol]\n---\n# Foo\n')
    write('docs/specs/2026-12-01/global.md', '---\nprojects: [app]\n---\n# Workspace level\n')
    write('docs/specs/2026-12-02/untagged.md', '# Without frontmatter\n')
    write('projects/wrenyard/docs/specs/2026-12-01-bar.md', '# Bar\n\n> 状态：已完成\n')
    const { documents } = await workspaceDocuments().listDocuments({ project: 'wrenyard' })
    expect(documents).toEqual([
      { project: 'wrenyard', kind: 'spec', name: '2026-12-01-bar', path: 'projects/wrenyard/docs/specs/2026-12-01-bar.md', title: 'Bar', status: '已完成' },
      { project: 'wrenyard', kind: 'spec', name: '2026-12-07-foo', path: 'docs/specs/2026-12-07/foo.md', title: 'Foo' },
    ])
    expect(await workspaceDocuments().listDocuments({ project: 'gol' })).toEqual({ documents: [
      { project: 'gol', kind: 'spec', name: '2026-12-07-foo', path: 'docs/specs/2026-12-07/foo.md', title: 'Foo' },
    ] })
    await expect(workspaceDocuments().listDocuments({ project: 'app' })).rejects.toMatchObject({ code: 'unknown_project' })
  })

  it('lets the root document win over a legacy document of the same logical name', async () => {
    write('docs/specs/2026-12-07/foo.md', '---\nprojects: [wrenyard]\n---\n# Root\n')
    write('projects/wrenyard/docs/specs/2026-12-07-foo.md', '# Legacy\n')
    expect((await workspaceDocuments().listDocuments({ project: 'wrenyard' })).documents).toEqual([
      { project: 'wrenyard', kind: 'spec', name: '2026-12-07-foo', path: 'docs/specs/2026-12-07/foo.md', title: 'Root' },
    ])
  })
})

describe('Creating documents', () => {
  // Windows compatibility audit: the slug becomes the filename stem.
  it.each(['aux', 'com9', 'notes.'])('rejects non-portable document name %j', async name => {
    await expect(workspaceDocuments().createDocument({ project: 'wrenyard', kind: 'spec', name, content: '# Test' }))
      .rejects.toMatchObject(refusals.badName)
  })

  it('writes today\'s root library document with the project in its frontmatter and refuses a second one', async () => {
    const docs = workspaceDocuments()
    const created = await docs.createDocument({ project: 'wrenyard', kind: 'spec', name: 'foo', content: '# Foo\n\n> 更新：2026-12-07T21:00:00+08:00\n' })
    const today = localDate()
    expect(created).toEqual({ project: 'wrenyard', kind: 'spec', name: `${today}-foo`, title: 'Foo', change: 'created', version: created.version })
    expect(read(`docs/specs/${today}/foo.md`)).toBe(`---\nprojects: [wrenyard]\n---\n\n# Foo\n\n> 更新：2026-12-07T21:00:00+08:00\n`)
    expect(existsSync(join(root, 'projects', 'wrenyard', 'docs'))).toBe(false)
    expect((await docs.listDocuments({ project: 'wrenyard', kind: 'spec' })).documents).toEqual([
      { project: 'wrenyard', kind: 'spec', name: `${today}-foo`, path: `docs/specs/${today}/foo.md`, title: 'Foo', updated: '2026-12-07T21:00:00+08:00' },
    ])
    await expect(docs.createDocument({ project: 'wrenyard', kind: 'spec', name: 'foo', content: '# Again\n' })).rejects.toMatchObject({ code: 'exists' })
    await expect(docs.createDocument({ project: 'app', kind: 'spec', name: 'foo', content: '# Nowhere\n' })).rejects.toMatchObject({ code: 'unknown_project' })
  })

  it('appends the project to an existing frontmatter and keeps every other key', async () => {
    const created = await workspaceDocuments().createDocument({ project: 'wrenyard', kind: 'report', name: 'bar',
      content: '---\n# owner note\nstatus: draft\nprojects: [gol]\n---\n# Bar\n' })
    expect(read(`docs/reports/${localDate()}/bar.md`)).toBe('---\n# owner note\nstatus: draft\nprojects: [ gol, wrenyard ]\n---\n# Bar\n')
    expect(created.title).toBe('Bar')
    for (const project of ['wrenyard', 'gol']) {
      expect((await workspaceDocuments().listDocuments({ project, kind: 'report' })).documents.map(doc => [doc.name, doc.path])).toEqual([[created.name, `docs/reports/${localDate()}/bar.md`]])
    }
    await expect(workspaceDocuments().createDocument({ project: 'wrenyard', kind: 'handoff', name: 'broken', content: '---\nprojects: [gol]\n# never closed\n' }))
      .rejects.toMatchObject({ code: 'bad_frontmatter' })
  })
})

describe('Reading, updating and deleting documents', () => {
  it('reads the root document first and falls back to the legacy directory', async () => {
    write('docs/specs/2026-12-07/foo.md', '---\nprojects: [wrenyard]\n---\n# Root\n')
    write('projects/wrenyard/docs/specs/2026-12-07-foo.md', '# Legacy\n')
    write('projects/wrenyard/docs/specs/2026-12-01-bar.md', '# Bar\n')
    const docs = workspaceDocuments()
    expect(await docs.readDocument({ project: 'wrenyard', kind: 'spec', name: '2026-12-07-foo' })).toMatchObject({ content: '---\nprojects: [wrenyard]\n---\n# Root\n' })
    expect(await docs.readDocument({ project: 'wrenyard', kind: 'spec', name: '2026-12-01-bar' })).toMatchObject({ content: '# Bar\n' })
    // A project the frontmatter does not name cannot reach the root document.
    await expect(docs.readDocument({ project: 'gol', kind: 'spec', name: '2026-12-07-foo' })).rejects.toMatchObject({ code: 'missing' })
    await expect(docs.readDocument({ project: 'wrenyard', kind: 'spec', name: '2026-12-07-gone' })).rejects.toMatchObject({ code: 'missing' })
  })

  it('refuses an update or edit that drops the project from a root document and leaves the file unchanged', async () => {
    const content = '---\nprojects: [wrenyard]\n---\n# Root\n'
    write('docs/specs/2026-12-07/foo.md', content)
    const docs = workspaceDocuments()
    const identity = { project: 'wrenyard', kind: 'spec', name: '2026-12-07-foo' } satisfies WorkspaceDocReadParams
    const { version } = await docs.readDocument(identity)
    await expect(docs.updateDocument({ ...identity, base_version: version, content: '---\nprojects: [gol]\n---\n# Changed\n' })).rejects.toMatchObject({ code: 'bad_frontmatter' })
    await expect(docs.updateDocument({ ...identity, base_version: version, content: '# No frontmatter\n' })).rejects.toMatchObject({ code: 'bad_frontmatter' })
    await expect(docs.editDocument({ ...identity, base_version: version, edits: [{ old: 'projects: [wrenyard]', new: 'projects: [gol]' }] })).rejects.toMatchObject({ code: 'bad_frontmatter' })
    expect(read('docs/specs/2026-12-07/foo.md')).toBe(content)
    const edited = await docs.editDocument({ ...identity, base_version: version, edits: [{ old: '# Root', new: '# Root, revised' }] })
    expect(edited).toMatchObject({ ...identity, change: 'updated' })
    expect(read('docs/specs/2026-12-07/foo.md')).toBe(`${content.replace('# Root', '# Root, revised')}`)
    await docs.deleteDocument({ ...identity, base_version: edited.version })
    expect(existsSync(join(root, 'docs/specs/2026-12-07/foo.md'))).toBe(false)
    expect(existsSync(join(root, 'projects/wrenyard/docs/specs/2026-12-07-foo.md'))).toBe(false)
  })

  it('updates and deletes a legacy document in place without a frontmatter requirement', async () => {
    write('projects/wrenyard/docs/specs/2026-12-01-bar.md', '# Bar\n')
    const docs = workspaceDocuments()
    const identity = { project: 'wrenyard', kind: 'spec', name: '2026-12-01-bar' } satisfies WorkspaceDocReadParams
    const updated = await docs.updateDocument({ ...identity, base_version: (await docs.readDocument(identity)).version, content: '# Bar, revised\n' })
    expect(updated).toMatchObject({ ...identity, change: 'updated' })
    expect(read('projects/wrenyard/docs/specs/2026-12-01-bar.md')).toBe('# Bar, revised\n')
    expect(existsSync(join(root, 'docs'))).toBe(false)
    expect(await docs.deleteDocument({ ...identity, base_version: updated.version })).toMatchObject({ change: 'deleted' })
  })

  it('refuses traversal, invalid date directories and date directories that escape the workspace', async () => {
    write('docs/specs/2026-12-07/foo.md', '---\nprojects: [wrenyard]\n---\n# Root\n')
    write('docs/specs/2026-13-99/odd.md', '---\nprojects: [wrenyard]\n---\n# Odd\n')
    write('docs/specs/notes/plain.md', '---\nprojects: [wrenyard]\n---\n# Plain\n')
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'workspace-root-docs-outside-')))
    writeFileSync(join(outside, 'foo.md'), '---\nprojects: [wrenyard]\n---\n# Escaped\n')
    symlinkSync(outside, join(root, 'docs/specs/2026-12-08'))
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const docs = workspaceDocuments()
    for (const name of ['..', '2026-12-07-..', '../2026-12-07-foo', '2026-13-99-odd', '.hidden', '2026-12-07-']) {
      await expect(docs.readDocument({ project: 'wrenyard', kind: 'spec', name }), name).rejects.toMatchObject(refusals.badName)
    }
    const escaped = { project: 'wrenyard', kind: 'spec', name: '2026-12-08-foo' } satisfies WorkspaceDocReadParams
    await expect(docs.readDocument(escaped)).rejects.toMatchObject(refusals.outside)
    await expect(docs.updateDocument({ ...escaped, base_version: '00000000', content: '# Changed\n' })).rejects.toMatchObject(refusals.outside)
    await expect(docs.deleteDocument({ ...escaped, base_version: '00000000' })).rejects.toMatchObject(refusals.outside)
    await expect(docs.createDocument({ project: 'wrenyard', kind: 'spec', name: '../escape', content: '# Escape\n' })).rejects.toMatchObject(refusals.badName)
    expect((await docs.listDocuments({ project: 'wrenyard' })).documents.map(doc => doc.name)).toEqual(['2026-12-07-foo'])
    expect(console.warn).toHaveBeenCalledWith('Skipping workspace document directory outside its canonical location: "docs/specs/2026-12-08"')
    expect(existsSync(join(outside, 'foo.md'))).toBe(true)
  })
})

describe('Ticket spec paths', () => {
  const legacySpec = 'projects/wrenyard/docs/specs/2026-12-07-foo.md'
  const relocatedSpec = 'docs/specs/2026-12-07/foo.md'
  const body = '# Foo\n\nThe specification body.\n'

  it('resolves a missing legacy path to the root library document and leaves anything else unavailable', async () => {
    write(relocatedSpec, body)
    write('projects/wrenyard/docs/specs/2026-12-01-here.md', 'Here\n')
    write('docs/other.md', 'Other\n')
    expect(await resolveWorkspaceSpecPath(root, 'projects/wrenyard/docs/specs/2026-12-01-here.md')).toEqual({ path: 'projects/wrenyard/docs/specs/2026-12-01-here.md', available: true })
    expect(await resolveWorkspaceSpecPath(root, 'docs/other.md')).toEqual({ path: 'docs/other.md', available: true })
    expect(await resolveWorkspaceSpecPath(root, legacySpec)).toEqual({ path: relocatedSpec, available: true })
    // The mapping follows the kind, date and slug; the frontmatter decides which projects the root document belongs to.
    expect(await resolveWorkspaceSpecPath(root, 'projects/gol/docs/specs/2026-12-07-foo.md')).toEqual({ path: relocatedSpec, available: true })
    for (const path of ['projects/wrenyard/docs/specs/2026-12-06-gone.md', 'docs/other.md/child.md', 'projects/wrenyard/docs/specs/2026-13-99-foo.md']) {
      expect(await resolveWorkspaceSpecPath(root, path), path).toEqual({ path, available: false })
    }
  })

  it('projects, reads and packs a relocated specification without rewriting the recorded path', async () => {
    write(relocatedSpec, body)
    const view = ticket([legacySpec])
    const spec = (await ticketFiles(root, view)).find(file => file.kind === 'spec')!
    expect(spec.id).toMatch(/^spec:[\da-f]{8}$/u)
    expect(spec).toMatchObject({ name: '2026-12-07-foo.md', uri: `workspace://${legacySpec}`, mime: 'text/markdown', bytes: Buffer.byteLength(body) })
    expect(await readTicketFile(root, view, spec.id)).toEqual({ id: spec.id, kind: 'spec', name: '2026-12-07-foo.md', mime: 'text/markdown', text: body })
    expect((await currentFactPack(root, view)).sections.specs.content).toEqual([{ path: legacySpec, text: body }])
    expect(JSON.parse(read(`tickets/${view.key}.json`)).spec_paths).toEqual([legacySpec])
  })

  it('keeps a specification unavailable when neither location holds it', async () => {
    const view = ticket([legacySpec])
    const spec = (await ticketFiles(root, view)).find(file => file.kind === 'spec')!
    expect(spec?.bytes).toBeUndefined()
    await expect(readTicketFile(root, view, spec.id)).rejects.toMatchObject({ code: 'file_unavailable' })
    expect((await currentFactPack(root, view)).sections.specs.content).toEqual([{ path: legacySpec, status: 'unavailable' }])
  })
})
