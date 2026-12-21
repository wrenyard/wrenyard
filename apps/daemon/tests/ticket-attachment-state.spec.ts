import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveWrenyardAttachmentsDir, workspaceHash } from '@wrenyard/paths'
import { createVerifiedEvidenceHandler } from '@wrenyard/paths/evidence'
import type { CleanupPreviewResult, CleanupRunResult } from '@wrenyard/protocol/storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { currentFactPack } from '../lib/core/router/ticket-fact-sources.mts'
import { viewEvidenceUpload } from '../lib/core/router/evidence-view.mts'
import { attachmentPrompt } from '../lib/core/ticket/attachments.mts'
import { factTicketFiles, readTicketFile, ticketFiles } from '../lib/core/ticket/files.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { closeDb, initDb } from '../lib/db/connection.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerStorageHandlers } from '../lib/server/handlers/storage.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { resolveWebEvidence } from '../lib/server/web-server.mts'
import { fixedBudget } from './resource-fixtures.ts'

// Source: Workspace 2.0 spec, sections E1–E2. Attachments are written below the
// state root, read back from the workspace during the migration, retained by
// ticket type and shown as expired once cleaned.
const png = readFileSync(new URL('../../../docs/images/agents.png', import.meta.url))
const pngSha = createHash('sha256').update(png).digest('hex')
const pngFile = `${pngSha.slice(0, 8)}-screen.png`
const day = 86_400_000

describe('Ticket attachments in the state root', () => {
  let root: string, workspace: string, state: string, rpc: RpcRouter, runtime: PiRuntimeService, service: TicketRouterService
  const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
  const ipc = <T,>(method: string, params: unknown) => rpc.invoke(method as WrenyardMethod, params, { transport: 'ipc' }) as Promise<T>
  const upload = (name: string, bytes: Buffer) => call('ticket.attachment.upload', { name, data: bytes.toString('base64') })
  const view = (key: string) => TicketBoard.run(workspace, true, board => board.view(key))
  // The state location of one workspace's attachments, and the pre-migration workspace location.
  const stored = (...parts: string[]) => join(resolveWrenyardAttachmentsDir(workspace), ...parts)
  const legacy = (...parts: string[]) => join(workspace, 'tickets', ...parts)
  const fileOf = (path: string) => path.split('/').at(-1)!
  const serve = (url: string) => createVerifiedEvidenceHandler(target => resolveWebEvidence(target, () => workspace))(new Request(`http://localhost${url}`))
  const put = (path: string, text: string) => {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, text)
    return path
  }

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-attachment-state-')))
    workspace = join(root, 'workspace')
    state = join(root, 'state')
    mkdirSync(workspace)
    vi.stubEnv('WRENYARD_STATE_HOME', state)
    await initDb(join(state, 'wrenyard.db'))
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'ok/fixture', reasoningEffort: 'low' } } }, { configDir: root })
    runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => { throw new Error('Not used') }, env: process.env })
    service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, service, runtime, readConfig)
    registerStorageHandlers(rpc, () => workspace)
  })

  afterEach(async () => {
    await service.stop()
    await runtime.shutdown()
    vi.useRealTimers()
    vi.unstubAllEnvs()
    await closeDb()
    rmSync(root, { recursive: true, force: true })
  })

  it('ST-1 writes a new attachment below the state root and keeps the recorded and projected addresses unchanged', async () => {
    const { token } = await upload('screen.png', png)
    const ticket = await call('ticket.create', { title: 'Inspect the report layout', uploads: [token] })
    expect(ticket.attachments).toHaveLength(1)
    expect(existsSync(stored(ticket.key, pngFile))).toBe(true)
    expect(readFileSync(stored(ticket.key, pngFile))).toEqual(png)
    expect(readdirSync(stored(ticket.key))).toEqual([pngFile])
    expect(existsSync(legacy('attachments'))).toBe(false)
    const raw = readFileSync(legacy(`${ticket.key}.json`), 'utf8')
    expect(JSON.parse(raw).attachments).toEqual([expect.objectContaining({ path: `attachments/${ticket.key}/${pngFile}` })])
    expect(raw).not.toContain(root)
    const projected = (await call('ticket.get', { key: ticket.key })).files.find(file => file.kind === 'upload')!
    expect(projected).toMatchObject({ uri: `ticket://attachments/${ticket.key}/${pngFile}`, name: 'screen.png', mime: 'image/png', sha256: pngSha, bytes: png.length })
    expect(projected.expired).toBeUndefined()
    // Attachments are private state: directories 0700, files 0600.
    expect(statSync(stored(ticket.key)).mode & 0o777).toBe(0o700)
    expect(statSync(stored(ticket.key, pngFile)).mode & 0o777).toBe(0o600)
  })

  it('resolves concurrent previews from the board without building ticket views and rejects a workspace switch', async () => {
    const uploads = await Promise.all([upload('screen.png', png), upload('notes.md', Buffer.from('notes'))])
    const { key } = await call('ticket.create', { title: 'Review files', uploads: uploads.map(item => item.token) })
    const views = vi.spyOn(TicketBoard.prototype, 'view')
    try {
      let active = workspace
      const media = await Promise.all(uploads.map(item => resolveWebEvidence(`/api/evidence/${key}/${item.id}`, () => active)))
      expect(media.map(item => item?.digest)).toEqual(uploads.map(item => item.id))
      expect(views).not.toHaveBeenCalled()
      active = ''
      expect(media.map(item => item?.isCurrent())).toEqual([false, false])
    } finally { views.mockRestore() }
  })

  it('ST-2 reads an attachment that only exists in the workspace through every reader and prefers the state copy', async () => {
    const notes = Buffer.from('# Workspace copy\nFull text')
    const notesUpload = await upload('notes.md', notes)
    const imageUpload = await upload('screen.png', png)
    const ticket = await call('ticket.create', { title: 'Read the attached notes', uploads: [notesUpload.token, imageUpload.token] })
    // A ticket from before the migration: its files exist below the workspace only.
    mkdirSync(legacy('attachments', ticket.key), { recursive: true })
    for (const item of ticket.attachments!) renameSync(stored(ticket.key, fileOf(item.path)), legacy(item.path))
    rmSync(stored(ticket.key), { recursive: true })
    writeFileSync(legacy(ticket.attachments![0].path), notes)
    writeFileSync(legacy(ticket.attachments![1].path), png)

    const current = view(ticket.key)
    const files = await ticketFiles(workspace, current)
    expect(files.filter(file => file.kind === 'upload').map(file => [file.name, file.expired]).sort()).toEqual([['notes.md', undefined], ['screen.png', undefined]])
    expect(files.map(file => file.uri)).toEqual(ticket.attachments!.map(item => `ticket://attachments/${ticket.key}/${fileOf(item.path)}`))
    const text = files.find(file => file.name === 'notes.md')!
    expect(await readTicketFile(workspace, current, text.id)).toMatchObject({ kind: 'upload', mime: 'text/markdown', text: '# Workspace copy\nFull text' })
    expect(await call('ticket.file.read', { key: ticket.key, id: text.id })).toMatchObject({ kind: 'upload', text: '# Workspace copy\nFull text' })
    expect((await factTicketFiles(workspace, current)).find(file => file.id === text.id)).toMatchObject({ text: '# Workspace copy\nFull text' })

    const image = await serve(`/api/evidence/${ticket.key}/${pngSha}`)
    expect(image.status).toBe(200)
    expect(image.headers.get('content-type')).toBe('image/png')
    expect(image.headers.get('cache-control')).toBe('private, max-age=31536000, immutable')
    expect(Buffer.from(await image.arrayBuffer())).toEqual(png)
    const document = await serve(`/api/evidence/${ticket.key}/${notesUpload.id}`)
    expect(document.status).toBe(200)
    expect(document.headers.get('content-type')).toBe('text/markdown')
    expect(await document.text()).toBe('# Workspace copy\nFull text')

    expect(attachmentPrompt(workspace, current)).toEqual(['## Ticket attachments',
      `text: ${legacy(ticket.attachments![0].path)}`, `image: ${legacy(ticket.attachments![1].path)}`])
    const seen = await viewEvidenceUpload(ticket.attachments![1], workspace, ticket.key, { id: imageUpload.id }, true, new AbortController().signal)
    expect(JSON.parse((seen.result[0] as { text: string }).text)).toMatchObject({ id: imageUpload.id, imageStatus: 'available' })
    expect(seen.result[1]).toMatchObject({ type: 'image' })

    // Once the state root holds the file, it wins over the workspace copy.
    put(stored(ticket.key, fileOf(ticket.attachments![0].path)), '# State copy\nFull text')
    expect(await call('ticket.file.read', { key: ticket.key, id: text.id })).toMatchObject({ text: '# State copy\nFull text' })
    expect(attachmentPrompt(workspace, current)[1]).toBe(`text: ${stored(ticket.key, fileOf(ticket.attachments![0].path))}`)
  })

  it('validates HTML uploads, keeps prototypes out of prompts and forces sandboxed downloads', async () => {
    for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from('a\0b'), png]) {
      await expect(upload('invalid.html', bytes)).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    }
    const text = '<title>原型</title><script>void 0</script>'
    const html = await upload('design.html', Buffer.from(text))
    const htm = await upload(`${'原'.repeat(60)}.HTM`, Buffer.from(`${text} `))
    const { key } = await call('ticket.create', { title: 'Explore the prototype', uploads: [html.token, htm.token] })
    const ticket = view(key)
    const paths = ticket.attachments!.map(item => fileOf(item.path))
    expect(paths).toEqual([`${html.id.slice(0, 8)}-design.html`, `${htm.id.slice(0, 8)}-${'原'.repeat(51)}.HTM`])
    expect(attachmentPrompt(workspace, ticket)).toEqual(['## Ticket attachments', ...paths.map(path => `html: ${stored(key, path)}`)])
    const files = await factTicketFiles(workspace, ticket)
    expect(files).toHaveLength(2)
    for (const file of files) {
      expect(file.mime).toBe('text/html')
      expect(file).not.toHaveProperty('text')
    }
    expect(await call('ticket.file.read', { key, id: html.id })).toMatchObject({ mime: 'text/html', text })
    const response = await serve(`/api/evidence/${key}/${html.id}`)
    expect(response.headers.get('content-type')).toBe('text/html')
    expect(response.headers.get('content-disposition')).toMatch(/^attachment\b/)
    expect(response.headers.get('content-security-policy')).toMatch(/^sandbox(?:;|$)/)
    expect(await response.text()).toBe(text)
  })

  it('shares the live spec, limits the preview at a UTF-8 boundary and downloads the full original', async () => {
    const spec = 'docs/design.htm'
    const path = put(join(workspace, spec), '<p>Shared prototype</p>')
    const create = (title: string) => call('ticket.create', { title, type: 'story', spec_paths: [spec] })
    const first = await create('Review the layout')
    const second = await create('Review navigation')
    const [file] = (await call('ticket.get', { key: first.key })).files
    expect(file).toMatchObject({ kind: 'spec', uri: `workspace://${spec}`, mime: 'text/html' })
    expect(JSON.stringify(await currentFactPack(workspace, view(first.key)))).not.toContain('Shared prototype')
    const prefix = 'x'.repeat(2 * 1024 * 1024 - 1)
    writeFileSync(path, `${prefix}界`)
    for (const { key } of [first, second]) {
      const preview = await call('ticket.file.read', { key, id: file.id })
      expect(preview.truncated).toBe(true)
      expect(preview.text).toBe(prefix)
      expect(existsSync(stored(key))).toBe(false)
    }
    const response = await serve(`/api/evidence/${second.key}/${file.id}`)
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('content-disposition')).toMatch(/^attachment;/)
    expect(response.headers.get('content-security-policy')).toMatch(/^sandbox(?:;|$)/)
    expect(await response.text()).toBe(`${prefix}界`)
    const other = await call('ticket.create', { title: 'Unrelated work' })
    expect((await serve(`/api/evidence/${other.key}/${file.id}`)).status).toBe(404)
  })

  it('ST-3 retains attachments by ticket type, protects active and unproven ones, expires the archive and leaves the workspace untouched', async () => {
    const start = Date.now()
    const ageTree = (path: string, ageDays: number) => {
      const time = new Date(start - ageDays * day)
      if (statSync(path).isDirectory()) for (const name of readdirSync(path)) ageTree(join(path, name), ageDays)
      utimesSync(path, time, time)
    }
    const ticket = (key: string, type: string, status = 'done') => put(legacy(`${key}.json`), JSON.stringify({ key, type, status }))
    const attachment = (key: string, ageDays: number) => {
      const dir = dirname(put(stored(key, pngFile), 'attachment'))
      ageTree(dir, ageDays)
      return dir
    }
    // Execution tickets keep seven days, Stories and Epics thirty; age is the newest file mtime.
    const removable = [attachment('GC-1', 8), attachment('GC-4', 31), attachment('GC-8', 7), attachment('GC-10', 30)]
    ticket('GC-1', 'task'); ticket('GC-4', 'story', 'backlog'); ticket('GC-8', 'subtask'); ticket('GC-10', 'epic')
    const retained = [attachment('GC-2', 6), attachment('GC-3', 8), attachment('GC-5', 8), attachment('GC-7', 8), attachment('GC-9', 29)]
    ticket('GC-2', 'task'); ticket('GC-3', 'story', 'backlog'); ticket('GC-5', 'bug', 'in_progress'); ticket('GC-7', 'task', 'in_review'); ticket('GC-9', 'story')
    // An unreadable ticket record, another workspace's namespace and a link are never removed.
    retained.push(attachment('GC-6', 8))
    const foreign = resolveWrenyardAttachmentsDir(join(root, 'other-workspace'))
    put(join(foreign, 'GC-1', pngFile), 'other workspace')
    ageTree(join(foreign, 'GC-1'), 8)
    const outside = put(join(root, 'outside', pngFile), 'outside')
    symlinkSync(dirname(outside), stored('GC-11'), 'junction')
    retained.push(stored('GC-11'))
    // Archived binaries expire after seven days by their newest mtime; younger ones and stray entries stay.
    put(stored('_archive', 'projects', 'app', 'docs', 'image.png'), 'binary')
    const archivedOld = stored('_archive', 'projects')
    ageTree(archivedOld, 8)
    put(stored('_archive', 'reports', 'export.html'), 'binary')
    const archivedFresh = stored('_archive', 'reports')
    ageTree(archivedFresh, 6)
    retained.push(archivedFresh, put(stored('stray.txt'), 'stray'))
    // The workspace copy of a cleaned attachment is never touched.
    const workspaceCopy = put(legacy('attachments', 'GC-1', pngFile), 'workspace copy')
    ageTree(workspaceCopy, 8)

    const preview = await ipc<CleanupPreviewResult>('storage.cleanup.preview', { categories: ['attachments'] })
    expect(preview.policy.categories).toMatchObject([{ id: 'attachments', retentionDays: 7, minimumRetentionDays: 7, removes: true }])
    expect(preview.candidates.filter(candidate => candidate.eligible).map(candidate => candidate.path).sort()).toEqual([...removable, archivedOld].sort())
    expect(preview.candidates.filter(candidate => !candidate.eligible).map(candidate => candidate.path).sort()).toEqual([...retained, join(foreign, 'GC-1')].sort())
    expect(preview.candidates.find(candidate => candidate.path === removable[1])?.reason).toContain('meets the retention threshold of 30d')
    expect(preview.candidates.find(candidate => candidate.path === removable[0])?.reason).toContain('meets the retention threshold of 7d')
    expect(preview.candidates.find(candidate => candidate.path === retained[1])?.reason).toContain('below the minimum diagnostic retention of 30d')
    expect(preview.candidates.find(candidate => candidate.path === retained[0])?.reason).toContain('below the minimum diagnostic retention of 7d')
    expect(preview.candidates.find(candidate => candidate.path === retained[2])?.reason).toContain('executing or in review')
    expect(preview.candidates.find(candidate => candidate.path === retained[3])?.reason).toContain('executing or in review')
    expect(preview.candidates.find(candidate => candidate.path === retained[4])?.reason).toContain('below the minimum diagnostic retention of 30d')
    expect(preview.candidates.find(candidate => candidate.path === retained[5])?.reason).toContain('unreadable')
    expect(preview.candidates.find(candidate => candidate.path === join(foreign, 'GC-1'))?.reason).toContain('another workspace')
    expect(preview.candidates.find(candidate => candidate.path === stored('GC-11'))?.reason).toContain('symlink')
    expect(existsSync(removable[0])).toBe(true)
    const everything = await ipc<CleanupPreviewResult>('storage.cleanup.preview', {})
    expect(everything.categories.map(category => category.id)).toContain('attachments')
    expect(everything.categories.find(category => category.id === 'attachments')).toMatchObject({ candidateCount: removable.length + retained.length + 2, eligibleCount: removable.length + 1 })

    const run = await ipc<CleanupRunResult>('storage.cleanup.run', { categories: ['attachments'] })
    expect(run.outcomes.filter(outcome => outcome.status === 'removed').map(outcome => outcome.path).sort()).toEqual([...removable, archivedOld].sort())
    expect(run.outcomes.filter(outcome => outcome.status === 'protected').map(outcome => outcome.path).sort()).toEqual([...retained, join(foreign, 'GC-1')].sort())
    for (const path of [...removable, archivedOld]) expect(existsSync(path)).toBe(false)
    for (const path of [...retained, join(foreign, 'GC-1')]) expect(existsSync(path)).toBe(true)
    expect(existsSync(stored('_archive'))).toBe(true)
    expect(existsSync(legacy('attachments', 'GC-1'))).toBe(true)
    expect(readFileSync(workspaceCopy, 'utf8')).toBe('workspace copy')
    expect(existsSync(outside)).toBe(true)
    expect((await ipc<CleanupRunResult>('storage.cleanup.run', { categories: ['attachments'] })).removedLogicalBytes).toBe(0)
  })

  it('ST-4 shows a cleaned attachment as expired, refuses to read it and drops it from the worker prompt', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const start = new Date('2026-12-01T12:00:00Z')
    vi.setSystemTime(start)
    const notes = await upload('notes.md', Buffer.from('# Notes\nFull text'))
    const screen = await upload('screen.png', png)
    const task = await call('ticket.create', { title: 'Read the attached notes', uploads: [notes.token, screen.token] })
    const brief = await upload('brief.md', Buffer.from('# Brief'))
    const story = await call('ticket.create', { type: 'story', title: 'Keep the story material', description: '## 验收标准\n- 保持原样。', uploads: [brief.token] })
    // Eight days later both attachment directories are eight days old: the task is past its window, the Story is not.
    vi.setSystemTime(start.getTime() + 8 * day)
    const fresh = await upload('fresh.txt', Buffer.from('fresh'))
    const recent = await call('ticket.create', { title: 'Attach a fresh note', uploads: [fresh.token] })
    for (const ticket of [task, story]) {
      for (const item of ticket.attachments!) utimesSync(stored(ticket.key, fileOf(item.path)), start, start)
      utimesSync(stored(ticket.key), start, start)
    }
    const run = await ipc<CleanupRunResult>('storage.cleanup.run', { categories: ['attachments'] })
    expect(run.outcomes.filter(outcome => outcome.status === 'removed').map(outcome => outcome.path)).toEqual([stored(task.key)])
    expect(existsSync(stored(story.key, fileOf(story.attachments![0].path)))).toBe(true)

    const current = view(task.key)
    const files = await ticketFiles(workspace, current)
    expect(files.filter(file => file.kind === 'upload').map(file => [file.name, file.expired]).sort()).toEqual([['notes.md', true], ['screen.png', true]])
    await expect(readTicketFile(workspace, current, notes.id)).rejects.toMatchObject({ code: 'file_expired' })
    await expect(call('ticket.file.read', { key: task.key, id: screen.id })).rejects.toMatchObject({ data: { code: 'file_expired' } })
    expect((await call('ticket.get', { key: task.key })).files.filter(file => file.kind === 'upload').map(file => file.expired)).toEqual([true, true])
    expect(attachmentPrompt(workspace, current)).toEqual([])
    expect((await factTicketFiles(workspace, current)).find(file => file.id === notes.id)).toMatchObject({ expired: true, text: null })
    expect((await serve(`/api/evidence/${task.key}/${pngSha}`)).status).toBe(404)

    // A missing file inside its window is unavailable rather than expired: the Story keeps thirty days, a fresh task attachment seven.
    rmSync(stored(story.key), { recursive: true })
    rmSync(stored(recent.key), { recursive: true })
    const storyView = view(story.key)
    const storyFile = (await ticketFiles(workspace, storyView)).find(file => file.name === 'brief.md')!
    expect(storyFile.expired).toBeUndefined()
    await expect(readTicketFile(workspace, storyView, storyFile.id)).rejects.toMatchObject({ code: 'file_unavailable' })
    await expect(call('ticket.file.read', { key: recent.key, id: fresh.id })).rejects.toMatchObject({ data: { code: 'file_unavailable' } })
    // Thirty-one days after the Story attachment was added it is expired too, as is the vanished note after its seven days.
    vi.setSystemTime(start.getTime() + 31 * day)
    expect((await ticketFiles(workspace, storyView)).find(file => file.name === 'brief.md')).toMatchObject({ expired: true })
    expect((await call('ticket.get', { key: recent.key })).files.find(file => file.kind === 'upload')!.expired).toBe(true)
  })
})
