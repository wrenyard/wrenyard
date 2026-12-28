import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { checkWorkspaceFileAccess, listWorkspaceFiles } from '../lib/daemon/services/bot-agents/workspace-files.mts'

const scope = new Set(['P'])
const markdown = (projects: string) => `---\nprojects: ${projects}\n---\nBody\n`
const owned = markdown('[P]')
const denied = { allowed: false, reason: expect.any(String) }
let sandbox: string, root: string

async function put(path: string, text = 'Body') {
  const file = join(root, path)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, text)
}

beforeEach(async () => {
  sandbox = await mkdtemp(join(tmpdir(), 'bot-files-'))
  root = join(sandbox, 'workspace')
  await mkdir(root)
})

afterEach(async () => {
  vi.restoreAllMocks()
  await rm(sandbox, { recursive: true, force: true })
})

const hidden = ['AGENTS.md', 'MEMORY.md', 'memories/item.md', 'tickets/item.md', 'bots/item.md',
  'projects/Q/AGENTS.md', 'projects/Prefix/notes.md', 'projects/P.wyproj', 'docs/other/note.md', 'instructions/note.txt']

it('lists sorted real files by kind and restricts child grants to their own subtree', async () => {
  const project = ['projects/P/AGENTS.md', 'projects/P/P.wyproj', 'projects/P/ci/ci.fmproj', 'projects/P/ci/config.json']
  const instructions = ['instructions/direct.md', 'instructions/nested/child.md']
  const docs = ['docs/handoff/date/item.md', 'docs/reports/item.md', 'docs/specs/date/item.md']
  for (const path of [...project, ...hidden, ...docs]) await put(path, owned)
  for (const dir of ['.git', 'node_modules', 'dist', 'out', 'build', 'coverage']) await put(`projects/P/${dir}/private`)
  await put(instructions[0], markdown('[P, P/ci]'))
  await put(instructions[1], markdown('P/ci'))
  await put('instructions/global.md')
  await put('instructions/other.md', markdown('[Q]'))
  await put('docs/specs/mixed.md', markdown('[P, Q]'))
  await put('docs/reports/empty.md', markdown('[]'))
  await put('docs/handoff/global.md')
  expect(await listWorkspaceFiles(root, scope)).toEqual({ files: [...docs, ...instructions, ...project] })
  for (const kind of ['project', 'instructions', 'docs'] as const) {
    expect(await listWorkspaceFiles(root, scope, { kind })).toEqual({ files: { project, instructions, docs }[kind] })
  }
  expect(await listWorkspaceFiles(root, new Set(['P/ci']))).toEqual({ files: [instructions[1], ...project.slice(2)] })
  expect(await listWorkspaceFiles(root, new Set())).toEqual({ files: [] })
})

it('keeps global and malformed Markdown private even with all projects in scope', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  await put('instructions/shared.md', markdown('[P, Q]'))
  for (const [name, text] of Object.entries({ global: 'Body', broken: markdown('[P'), empty: markdown('[]'), invalid: markdown('[null]') })) {
    const path = `instructions/${name}.md`
    await put(path, text)
    expect(await checkWorkspaceFileAccess(root, '*', 'read', { path })).toEqual(denied)
  }
  expect(await listWorkspaceFiles(root, '*')).toEqual({ files: ['instructions/shared.md'] })
  expect(warn).toHaveBeenCalledWith(expect.stringContaining('instructions/broken.md'))
})

it('warns per malformed document and keeps project-local files repairable', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  const broken = ['instructions/bad.md', 'docs/specs/open.md']
  await put(broken[0], markdown('[P'))
  await put(broken[1], '---\nprojects: [P]\n')
  await put('instructions/good.md', owned)
  await put('projects/P/instructions/bad.md', markdown('[P'))
  expect(await listWorkspaceFiles(root, scope)).toEqual({ files: ['instructions/good.md', 'projects/P/instructions/bad.md'] })
  expect(warn).toHaveBeenCalledTimes(2)
  for (const path of broken) {
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path))
    expect(await checkWorkspaceFileAccess(root, scope, 'write', { path, content: owned })).toEqual(denied)
  }
  expect(await checkWorkspaceFileAccess(root, scope, 'write', { path: 'projects/P/instructions/bad.md', content: 'Fixed' })).toMatchObject({ allowed: true })
})

it('allows project files, inherited grants and portable separators without requiring registration', async () => {
  for (const path of ['projects/P/AGENTS.md', 'projects/P/P.wyproj', 'projects/P/ci/ci.fmproj']) {
    await put(path)
    for (const tool of ['read', 'edit', 'write'] as const) {
      expect(await checkWorkspaceFileAccess(root, scope, tool, { path: path.replaceAll('/', '\\'), oldText: 'Body', newText: 'New', content: 'New' }))
        .toEqual({ allowed: true, path })
    }
  }
  expect(await checkWorkspaceFileAccess(root, scope, 'read', { path: './projects//P/AGENTS.md' })).toEqual({ allowed: true, path: 'projects/P/AGENTS.md' })
  const path = 'projects/P/ci/new/file.txt'
  expect(await checkWorkspaceFileAccess(root, new Set(['P/ci']), 'write', { path, content: 'New' })).toEqual({ allowed: true, path })
  expect(await checkWorkspaceFileAccess(root, new Set(['P/ci']), 'read', { path: 'projects/P/AGENTS.md' })).toEqual(denied)
})

it.each(['instructions/nested/rules.md', 'docs/specs/date/file.md', 'docs/reports/file.md', 'docs/handoff/item.md'])(
  'checks old and proposed ownership without mutating %s', async path => {
    const allowed = { allowed: true, path }
    const check = (tool: 'read' | 'edit' | 'write', args = {}) => checkWorkspaceFileAccess(root, scope, tool, { path, ...args })
    const invalid = ['Body', markdown('[]'), markdown('[P, Q]'), markdown('[P, 1]'), markdown('[P'), markdown('[P/../Q]')]
    const missing = await check('read')
    expect(missing).toEqual(denied)
    expect(await check('edit', { oldText: 'Body', newText: 'New' })).toEqual(denied)
    expect(await check('write', { content: markdown('P/ci') })).toEqual(allowed)
    for (const content of invalid) expect(await check('write', { content })).toEqual(denied)
    await put(path, owned)
    expect(await check('read')).toEqual(allowed)
    expect(await check('write', { content: markdown('[P/ci, P]') })).toEqual(allowed)
    expect(await check('edit', { oldText: '[P]', newText: '[P/ci]' })).toEqual(allowed)
    for (const newText of ['', 'projects: []', 'projects: [P, Q]', 'projects: [P']) {
      expect(await check('edit', { oldText: 'projects: [P]', newText })).toEqual(denied)
    }
    expect(await readFile(join(root, path), 'utf8')).toBe(owned)
    for (const text of [...invalid, markdown('[Q]')]) {
      await put(path, text)
      expect(await check('read')).toEqual(missing)
      expect(await check('write', { content: owned })).toEqual(denied)
      expect(await check('edit', { oldText: text, newText: owned })).toEqual(denied)
    }
  },
)

it('validates the original BOM together with the edited Markdown frontmatter', async () => {
  const path = 'instructions/rules.md'
  await put(path, '\uFEFF' + owned)
  const edit = (newText: string) => checkWorkspaceFileAccess(root, scope, 'edit', {
    path, edits: [{ oldText: '---\nprojects: [P]', newText }],
  })
  expect(await edit('---\nprojects: [P/ci]')).toEqual({ allowed: true, path })
  expect(await edit('\uFEFF---\nprojects: [P]')).toEqual(denied)
})

it('previews all native edits against the original CRLF file and rejects ambiguous replacements', async () => {
  const path = 'instructions/rules.md'
  await put(path, owned.replaceAll('\n', '\r\n'))
  const edit = (edits: unknown[]) => checkWorkspaceFileAccess(root, scope, 'edit', { path, edits })
  const body = { oldText: 'Body', newText: 'New' }
  expect(await edit([body, { oldText: 'projects: [P]\n', newText: 'projects: P/ci\n' }])).toEqual({ allowed: true, path })
  expect(await checkWorkspaceFileAccess(root, scope, 'edit', { path, edits: [body], oldText: '[P]', newText: '[Q]' })).toEqual(denied)
  for (const oldText of ['[P]', '---', 'Missing', 'Body']) {
    expect(await edit([body, { oldText, newText: '[Q]' }])).toEqual(denied)
  }
})

it('hides sensitive paths and rejects traversal, absolute paths and nonportable segments for every tool', async () => {
  for (const path of hidden) await put(path, owned)
  const paths = [...hidden, undefined, null, 3, '', 'projects/P/a\0b', '../projects/P/file', 'projects/P/../P/file',
    'projects\\P\\..\\Q\\file', 'projects\\Q\\AGENTS.md', '/projects/P/file', 'C:\\projects\\P\\file', 'D:/projects/P/file',
    '\\\\server\\projects\\P\\file', 'projects/P/NUL.txt', 'projects/P/notes:stream', 'projects/P/.. /file']
  for (const path of paths) {
    for (const tool of ['read', 'edit', 'write'] as const) {
      expect(await checkWorkspaceFileAccess(root, scope, tool, { path, content: owned, oldText: 'Body', newText: 'New' })).toEqual(denied)
    }
  }
})

it('blocks linked ancestors, including library roots, for scans and new writes through a workspace alias', async () => {
  await put('projects/P/ok.md')
  await put('projects/Q/secret.md', owned)
  await mkdir(join(root, 'docs'))
  const outside = join(sandbox, 'outside')
  await mkdir(outside)
  await writeFile(join(outside, 'secret.md'), owned)
  const alias = join(sandbox, 'alias')
  await symlink(root, alias, 'junction')
  const links = ['projects/P/other', 'projects/P/outside', 'instructions', 'docs/specs']
  for (const path of links) {
    await symlink(path.endsWith('other') ? join(root, 'projects/Q') : outside, join(root, path), 'junction')
    expect(await checkWorkspaceFileAccess(alias, scope, 'read', { path: `${path}/secret.md` })).toEqual(denied)
    expect(await checkWorkspaceFileAccess(alias, scope, 'write', { path: `${path}/new/item.md`, content: owned })).toEqual(denied)
  }
  expect(await listWorkspaceFiles(alias, scope)).toEqual({ files: ['projects/P/ok.md'] })
})

it.skipIf(process.platform === 'win32')('blocks file symlinks, including dangling write targets', async () => {
  await put('projects/P/ok.md')
  await put('projects/Q/secret.md', owned)
  await mkdir(join(root, 'instructions'))
  await symlink(join(root, 'projects/Q/secret.md'), join(root, 'projects/P/secret.md'))
  await symlink(join(sandbox, 'missing.md'), join(root, 'instructions/new.md'))
  for (const path of ['projects/P/secret.md', 'instructions/new.md']) {
    expect(await checkWorkspaceFileAccess(root, scope, 'write', { path, content: owned })).toEqual(denied)
    expect(await checkWorkspaceFileAccess(root, scope, 'read', { path })).toEqual(denied)
  }
  expect(await listWorkspaceFiles(root, scope)).toEqual({ files: ['projects/P/ok.md'] })
})
