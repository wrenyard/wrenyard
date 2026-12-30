// L3 half of channel-store.spec.ts: these tests start real child processes (ffmpeg). The in-process cases stay in
// channel-store.spec.ts. docs/development.md describes the test tiers.
// Source: Spec 03 Feature 7 (project-agnostic channels, mandatory Owner Bot,
// threads and the five typed rich card payloads).
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { reviewClipPath } from './review-clip.ts'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { channelAttachmentUrl } from '@wrenyard/protocol/channel'
import { createVerifiedEvidenceHandler } from '@wrenyard/paths/evidence'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { ChannelStore } from '../lib/daemon/services/channel-store.mts'
import { registerChannelHandlers } from '../lib/server/handlers/channel.mts'
import { RpcRouter } from '../lib/server/rpc-router.mts'

let stateRoot: string
let workspaceRoot: string
let store: ChannelStore
let router: RpcRouter

beforeEach(() => {
  stateRoot = mkdtempSync(join(tmpdir(), 'wrenyard-channel-state-'))
  workspaceRoot = mkdtempSync(join(tmpdir(), 'wrenyard-channel-ws-'))
  store = new ChannelStore({ stateRoot, workspaceRoot })
  router = new RpcRouter()
  registerChannelHandlers(router, store)
})
afterEach(() => {
  rmSync(stateRoot, { recursive: true, force: true })
  rmSync(workspaceRoot, { recursive: true, force: true })
})

const reopen = () => new ChannelStore({ stateRoot, workspaceRoot })
const user = { authorId: 'user', authorKind: 'user' as const }

// Channel file attachments, storage and recovery.
it('restores mixed file and video attachments without image dimensions and supports video seeking', async () => {
  const { id: channelId } = await store.createChannel({ name: 'exports', ownerBotId: 'owner' })
  const clip = readFileSync(reviewClipPath())
  const files = [
    ['report.md', 'text/markdown', Buffer.from('# Report')], ['data.json', 'application/json', Buffer.from('{}')],
    ['rows.csv', 'text/csv', Buffer.from('a,b')], ['output.log', 'text/plain', Buffer.from('completed')],
    ['notes.txt', 'text/plain', Buffer.from('notes')], ['guide.pdf', 'application/pdf', Buffer.from('%PDF-1.4\n%%EOF')],
    ['empty.zip', 'application/zip', Buffer.concat([Buffer.from('504b0506', 'hex'), Buffer.alloc(18)])],
    ['clip.webm', 'video/webm', clip],
    ['preview.mp4', 'video/mp4', Buffer.from('000000106674797069736f6d00000000000000086d646174', 'hex')],
  ] as const
  const uploads = await Promise.all(files.map(async ([name, , data]) => {
    const { token } = await router.invoke('channel.attachment.upload', { channelId, name, data: data.toString('base64') }) as { token: string }
    return token
  }))
  const { message } = await router.invoke('channel.message.post', { ...user, channelId, uploads }) as { message: import('@wrenyard/protocol/channel').ChannelMessage }
  const restored = reopen()
  expect(await restored.getMessage(channelId, message.id)).toEqual(message)
  expect(message.attachments).toStrictEqual(files.map(([name, mime, data]) => ({ name, mime, bytes: data.length, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) })))
  const video = message.attachments!.find(file => file.mime === 'video/webm')!
  const serve = createVerifiedEvidenceHandler(async () => {
    const media = await restored.resolveAttachment(channelId, message.id, video.sha256)
    return media && { ...media, isCurrent: () => true }
  })
  const response = await serve(new Request(`http://localhost${channelAttachmentUrl(channelId, message.id, video.sha256)}`, { headers: { Range: 'bytes=2-9' } }))
  expect(response.status).toBe(206)
  expect(response.headers.get('content-disposition')).toBe('inline; filename="clip.webm"; filename*=UTF-8\'\'clip.webm')
  expect(Buffer.from(await response.arrayBuffer())).toEqual(clip.subarray(2, 10))
})
