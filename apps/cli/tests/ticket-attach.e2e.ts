import { createHash } from 'node:crypto'
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { WrenyardIpcClient } from '@wrenyard/control'
import type { DaemonStatusResult } from '../../daemon/lib/protocol/methods/daemon.mts'
import { MAX_TICKET_ATTACHMENT_BYTES } from '@wrenyard/protocol/common'
import { crc32 } from 'node:zlib'
import { expect, it } from 'vitest'
import { TicketBoard } from '../../daemon/lib/core/ticket/store.mts'
import { createTicketDaemon, runCli } from './ticket-daemon.ts'
import { reviewClipPath } from '../../daemon/tests/review-clip.ts'

// Source: Decision-first ticket spec, ATT_2a.
it('ATT_2a attaches local images through create, update and comment, and opens them through Web', async () => {
  const { root, workspace, socket, state, start } = createTicketDaemon()
  const screenshots = ['agents.png', 'mobile/390x844-light.png', 'mobile/390x844-dark.png'].map(image => {
    const bytes = readFileSync(new URL(`../../../docs/images/${image}`, import.meta.url))
    const name = basename(image)
    const path = join(root, name)
    writeFileSync(path, bytes)
    return { name, path, bytes }
  })
  const [first, second, third] = screenshots
  await start()
  const create = await runCli(['ticket', 'create', '--title', 'Inspect the screenshot', '--attach', first.path, '--attach', second.path, '--json'])
  expect(create.stderr).toBe('')
  expect(create.code).toBe(0)
  const { key } = create.json<{ key: string }>()
  const update = await runCli(['ticket', 'update', key, '--attach', first.path, '--json'])
  expect(update.code, update.stderr).toBe(0)
  const comment = await runCli(['ticket', 'comment', key, '--body', 'Compare this state', '--attach', third.path, '--json'])
  expect(comment.code, comment.stderr).toBe(0)
  const show = await runCli(['ticket', 'show', key, '--json'])
  expect(show.code, show.stderr).toBe(0)
  const ticket = show.json<{ attachments: { id: string; name: string; path: string }[]; comments: unknown[] }>()
  expect(ticket.attachments.map(item => item.name)).toEqual(screenshots.map(item => item.name))
  const [, , latest] = ticket.attachments
  expect(ticket.comments).toMatchObject([{ body: 'Compare this state', attachments: [latest.id] }])
  expect(show.stdout).not.toContain(root)

  const client = new WrenyardIpcClient({ path: socket })
  try {
    const { web } = await client.request<DaemonStatusResult>('daemon.status', {})
    expect(web?.enabled).toBe(true)
    const response = await fetch(`${web!.url}/api/evidence/${key}/${latest.id}`)
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('image/png')
    expect(Buffer.from(await response.arrayBuffer())).toEqual(third.bytes)
    const base = web!.url
    expect((await fetch(`${base}/api/evidence/TKT-99/${latest.id}`)).status).toBe(404)

    // Put a correctly sized ancillary chunk before IEND to exercise the exact limit over HTTP.
    const chunk = Buffer.alloc(MAX_TICKET_ATTACHMENT_BYTES - first.bytes.length)
    chunk.writeUInt32BE(chunk.length - 12)
    chunk.write('tEXt', 4)
    chunk.write('Fixture', 8)
    chunk.fill(0x78, 16, chunk.length - 4)
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
    const exact = Buffer.concat([first.bytes.subarray(0, -12), chunk, first.bytes.subarray(-12)])
    const post = async (method: string, params: object) => {
      const response = await fetch(`${base}/api/rpc`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ method, params }) })
      expect(response.status).toBe(200)
      return response.json()
    }
    const boundary = await post('ticket.attachment.upload', { name: 'limit.png', data: exact.toString('base64') })
    expect(boundary.result).toMatchObject({ id: createHash('sha256').update(exact).digest('hex') })
    const updated = await post('ticket.update', { key, uploads: [boundary.result.token] })
    expect(updated.result.attachments.at(-1)).toMatchObject({ name: 'limit.png', bytes: MAX_TICKET_ATTACHMENT_BYTES })

    await client.request('ticket.transition', { key, to: 'in_progress' })
    const video = readFileSync(reviewClipPath())
    const videoDir = join(state, 'evidence', key)
    mkdirSync(videoDir, { recursive: true })
    const videoPath = join(videoDir, 'review.webm')
    writeFileSync(videoPath, video)
    const uri = `state://evidence/${key}/review.webm`
    const sha = createHash('sha256').update(video).digest('hex')
    await TicketBoard.mutateAsync(workspace, board => board.completeDelivery(key, { actor: 'local' }, {
      candidate: null, commit: null, released: false, evidence: [{ kind: 'video', uri, sha256: sha, bytes: video.length }],
    }))
    await client.request('ticket.comment', { key, body: 'Review recording', author: 'ticket-bot', attachments: [uri] })
    expect(await client.request('ticket.chat.list', { key })).toEqual({ activeRuns: [], hasMore: false, totalCount: 4, messages: expect.arrayContaining([
      expect.objectContaining({ authorKind: 'bot', authorId: 'ticket-bot', cards: [expect.objectContaining({ kind: 'evidence',
        artifacts: [expect.objectContaining({ uri, mediaType: 'video' })] })] }),
    ]) })
    const clip = await fetch(`${base}/api/evidence/${key}/${sha}`, { headers: { range: 'bytes=0-511' } })
    expect(clip.status).toBe(206)
    expect(clip.headers.get('content-type')).toBe('video/webm')
    expect(Buffer.from(await clip.arrayBuffer())).toEqual(video.subarray(0, 512))
    const current = await client.request<{ files: { id: string; kind: string }[] }>('ticket.get', { key })
    const evidence = current.files.find(file => file.kind === 'evidence')!
    expect(evidence.id).toMatch(/^ev:[a-f0-9]{8}$/)
    const read = await client.request<{ url: string }>('ticket.file.read', { key, id: evidence.id })
    const verified = await fetch(`${base}${read.url}`, { headers: { range: 'bytes=0-511' } })
    expect(verified.status).toBe(206)
    expect(verified.headers.get('content-type')).toBe('video/webm')
    expect(Buffer.from(await verified.arrayBuffer())).toEqual(video.subarray(0, 512))
  } finally { client.close() }
}, 30_000)

// Branch delivery automation spec, section C2.
it('ATT_2b attaches Markdown and video through the CLI and reads them by file id', async () => {
  const { root, socket, start } = createTicketDaemon()
  const markdown = join(root, 'notes.md')
  const video = join(root, 'review.webm')
  writeFileSync(markdown, '# Acceptance notes\nThe caption is readable.')
  copyFileSync(reviewClipPath(), video)
  await start()
  const create = await runCli(['ticket', 'create', '--title', 'Review attached acceptance material', '--attach', markdown, '--attach', video, '--json'])
  expect(create.code, create.stderr).toBe(0)
  const { key } = create.json<{ key: string }>()
  const show = await runCli(['ticket', 'show', key, '--json'])
  const ticket = show.json<{ attachments: { id: string; mime: string; path: string }[] }>()
  expect(ticket.attachments.map(item => item.mime)).toEqual(['text/markdown', 'video/webm'])
  const client = new WrenyardIpcClient({ path: socket })
  try {
    expect(await client.request('ticket.file.read', { key, id: ticket.attachments[0].id })).toMatchObject({ kind: 'upload', mime: 'text/markdown', text: '# Acceptance notes\nThe caption is readable.' })
    expect(await client.request('ticket.file.read', { key, id: ticket.attachments[1].id })).toMatchObject({ kind: 'upload', mime: 'video/webm',
      url: `/api/evidence/${key}/${ticket.attachments[1].id}` })
    const { web } = await client.request<DaemonStatusResult>('daemon.status', {})
    const response = await fetch(`${web!.url}/api/evidence/${key}/${ticket.attachments[1].id}`, { headers: { range: 'bytes=0-31' } })
    expect(response.status).toBe(206)
    expect(response.headers.get('content-type')).toBe('video/webm')
  } finally { client.close() }
}, 30_000)
