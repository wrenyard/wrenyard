// L3 half of ticket-attachments.spec.ts: these tests start real child processes (git, sh, ps, ffmpeg). The in-process cases stay in
// ticket-attachments.spec.ts. docs/development.md describes the test tiers.
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { resolveWrenyardAttachmentsDir } from '@wrenyard/paths'
import { MAX_TICKET_ATTACHMENT_BYTES } from '@wrenyard/protocol/common'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { normalizeWrenyardServiceConfig } from '../lib/config/normalize.mts'
import { verifyAcceptanceArtifact } from '../lib/core/router/acceptance.mts'
import { reviewIntentHash } from '../lib/core/ticket/intent-tree.mts'
import { viewEvidenceUpload } from '../lib/core/router/evidence-view.mts'
import { TicketBoard } from '../lib/core/ticket/store.mts'
import { PiRuntimeService } from '../lib/daemon/execution/pi-runtime-service.mts'
import { fixedBudget } from './resource-fixtures.ts'
import { TicketRouterService } from '../lib/daemon/services/ticket-router-service.mts'
import type { WrenyardMethod, MethodParams, MethodResult } from '../lib/protocol/registry.mts'
import { registerTicketHandlers } from '../lib/server/handlers/ticket.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'
import { installFakePi } from './fake-pi.ts'
import { reviewClipPath } from './review-clip.ts'

const png = readFileSync(new URL('../../../docs/images/agents.png', import.meta.url))

// Source: Decision-first ticket spec, ATT_1a–ATT_1d.
describe('Ticket attachments', () => {
  let root: string
  let workspace: string
  let rpc: RpcRouter
  let runtime: PiRuntimeService
  let service: TicketRouterService
  const call = <M extends WrenyardMethod>(method: M, params: MethodParams<M>) => rpc.invoke(method, params) as Promise<MethodResult<M>>
  const upload = (name = 'screen.png', bytes = png) => call('ticket.attachment.upload', { name, data: bytes.toString('base64') })
  // Attachments live below the state root, keyed by workspace hash; the workspace keeps no attachment bytes.
  const stored = (...parts: string[]) => join(resolveWrenyardAttachmentsDir(workspace), ...parts)

  beforeEach(async () => {
    root = realpathSync(mkdtempSync(join(tmpdir(), 'ticket-attachments-')))
    workspace = join(root, 'workspace')
    mkdirSync(workspace)
    vi.stubEnv('WRENYARD_STATE_HOME', join(root, 'state'))
    const readConfig = () => normalizeWrenyardServiceConfig({ workspace: { root: workspace }, models: { default: { model: 'ok/fixture', reasoningEffort: 'low' } } }, { configDir: root })
    const executable = installFakePi(root)
    runtime = new PiRuntimeService({ readConfig, resolveExecutable: async () => executable, env: { ...process.env, FAKE_PI_ARGV_LOG: join(root, 'argv.jsonl') } })
    service = new TicketRouterService(workspace, readConfig, await fixedBudget(), runtime)
    rpc = new RpcRouter()
    registerTicketHandlers(rpc, service, runtime, readConfig)
  })

  afterEach(async () => {
    await service.stop()
    await runtime.shutdown()
    vi.unstubAllEnvs()
    rmSync(root, { recursive: true, force: true })
  })

  it('ATT_1b validates document and video payloads and rejects files beyond 10 MB', async () => {
    await expect(upload('looks-like.png', Buffer.from('ordinary text'))).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    await expect(upload('truncated.png', png.subarray(0, 40))).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    await expect(upload('invalid.pdf', Buffer.from('%PDF-1.4\nbroken'))).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    await expect(upload('empty.txt', Buffer.alloc(0))).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    await expect(upload('invalid.md', Buffer.from([0xff, 0xfe, 0xfd]))).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    const ftyp = Buffer.alloc(20)
    ftyp.writeUInt32BE(20); ftyp.write('ftyp', 4); ftyp.write('isom', 8); ftyp.write('0000', 12)
    await expect(upload('no-media.mp4', ftyp)).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    await expect(upload('text.webm', Buffer.from('prefix webm segment text'))).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    const uploads = await Promise.all([
      upload('notes.md', Buffer.from('# Notes\nFull text')),
      upload('notes.txt', Buffer.from('Plain text')),
      upload('guide.pdf', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n')),
      upload('clip.webm', readFileSync(reviewClipPath())),
    ])
    const ticket = await call('ticket.create', { title: 'Read documents and video', uploads: uploads.map(item => item.token) })
    expect(ticket.attachments?.map(item => [item.name, item.mime, item.width, item.height])).toEqual([
      ['notes.md', 'text/markdown', undefined, undefined], ['notes.txt', 'text/plain', undefined, undefined],
      ['guide.pdf', 'application/pdf', undefined, undefined], ['clip.webm', 'video/webm', undefined, undefined],
    ])
    const oversized = Buffer.alloc(MAX_TICKET_ATTACHMENT_BYTES + 1)
    png.copy(oversized)
    const beforeOversized = readdirSync(stored(ticket.key))
    const rawBeforeOversized = readFileSync(join(workspace, 'tickets', `${ticket.key}.json`), 'utf8')
    await expect(upload('large.png', oversized)).rejects.toMatchObject({ data: { code: 'attachment_too_large' } })
    // Oversized staging is rejected before any ticket file or attachment directory entry is written.
    expect(readdirSync(stored(ticket.key))).toEqual(beforeOversized)
    expect(readFileSync(join(workspace, 'tickets', `${ticket.key}.json`), 'utf8')).toBe(rawBeforeOversized)
  })

  it('ATT_1c lists images from chat and comments and evidence from the review bot', async () => {
    const { token, id } = await upload()
    const { key } = await call('ticket.create', { title: 'Check the report layout', project: 'report' })
    await expect(call('ticket.chat.send', { key, message: 'Undeclared image', attachments: [id] })).rejects.toMatchObject({ data: { code: 'invalid_attachment' } })
    await call('ticket.chat.send', { key, message: 'Compare this layout', uploads: [token] })
    await call('ticket.comment', { key, body: 'Same layout', attachments: [id] })
    const todoId = '1234abcd'
    const uri = `state://evidence/${key}/${todoId}/review.png`
    const evidenceDir = join(root, 'state', 'evidence', key, todoId)
    mkdirSync(evidenceDir, { recursive: true })
    const path = join(evidenceDir, 'review.png')
    writeFileSync(path, png)
    const evidence = { uri, ...await verifyAcceptanceArtifact(path, evidenceDir) }
    const commit = 'a'.repeat(40)
    TicketBoard.run(workspace, false, board => {
      board.claim(key, { todo_id: todoId, worktree_id: todoId, branch: 'report' })
      const candidate = board.handoff(key, commit)
      board.recordReview(key, commit, reviewIntentHash(candidate), { whatChanged: 'Updated the layout', whatVerified: 'Checked the crop',
        decisionNeeded: false, reason: 'Ready to ship' }, [evidence])
    })
    const thread = (await call('ticket.chat.list', { key })).messages
    expect(thread).toEqual(expect.arrayContaining([
      expect.objectContaining({ authorKind: 'user', text: 'Compare this layout', attachments: [id] }),
      expect.objectContaining({ authorKind: 'user', text: 'Same layout', attachments: [id] }),
      expect.objectContaining({ authorKind: 'bot', text: expect.stringContaining('Checked the crop'),
        cards: [expect.objectContaining({ kind: 'evidence', artifacts: [expect.objectContaining({ uri, mediaType: 'image' })] })] }),
    ]))
  })

  it('ATT_1e returns a contact sheet for an uploaded video through evidence_view', async () => {
    const { token } = await upload('clip.webm', readFileSync(reviewClipPath()))
    const ticket = await call('ticket.create', { title: 'Inspect the uploaded recording', uploads: [token] })
    const result = await viewEvidenceUpload(ticket.attachments![0], workspace, ticket.key, { id: ticket.attachments![0].id }, true, new AbortController().signal)
    expect(result.result).toHaveLength(2)
    const [metadata, image] = result.result as { type: string; text?: string; data?: string }[]
    expect(JSON.parse(metadata.text!)).toMatchObject({ id: ticket.attachments![0].id, mime: 'video/webm', imageStatus: 'available', durationMs: expect.any(Number) })
    expect(image?.type).toBe('image')
    expect(image?.data?.startsWith('/9j/')).toBe(true)
  }, 30_000)

  it('ATT_1d launches a worker with the readable workspace screenshot and a clean code worktree', async () => {
    const checkout = join(root, 'checkout')
    execFileSync('git', ['init', '-qb', 'main', checkout])
    execFileSync('git', ['-c', 'user.name=Fixture', '-c', 'user.email=noreply@example.org', 'commit', '--allow-empty', '-qm', 'chore: seed repository'], { cwd: checkout })
    const project = join(workspace, 'projects', 'report')
    mkdirSync(project, { recursive: true })
    writeFileSync(join(project, 'report.fmproj'), JSON.stringify({ name: 'report', description: 'Report project', hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' } }))
    const story = await call('ticket.create', { title: 'Compare the report layouts', type: 'story', project: 'report', uploads: [(await upload('original.png')).token] })
    const ticket = await call('ticket.create', { title: 'Inspect the report layout', project: 'report', parent: story.key, uploads: [(await upload()).token] })
    expect((await call('router.tick', { project: 'report' })).picked_up).toEqual([ticket.key])
    const [todo] = await call('ticket.runtime.list', { project: 'report' })
    const path = stored(ticket.key, ticket.attachments![0].path.split('/').at(-1)!)
    const original = stored(story.key, story.attachments![0].path.split('/').at(-1)!)
    const prompt = readFileSync(join(dirname(todo.worker.result_file), 'worker-prompt.md'), 'utf8')
    expect(prompt).toContain('## Ticket attachments')
    expect(prompt).not.toContain('Read images and text directly')
    expect(prompt).toContain(`image: ${path}`)
    expect(prompt).toContain(`image: ${original}`)
    await expect.poll(() => {
      if (!existsSync(join(root, 'argv.jsonl'))) return ''
      const args = JSON.parse(readFileSync(join(root, 'argv.jsonl'), 'utf8').trim().split('\n')[0])
      return [args.at(-1), args[args.indexOf('--append-system-prompt') + 1]]
    }, { timeout: 5_000 }).toEqual([prompt, expect.stringContaining('Read images and text directly when needed. PDF and video files must not be decoded as images.')])
    expect(readFileSync(path)).toEqual(png)
    expect(execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: todo.worktree_path!, encoding: 'utf8' })).toBe('')
    expect(existsSync(join(todo.worktree_path!, 'tickets'))).toBe(false)
  })
})
