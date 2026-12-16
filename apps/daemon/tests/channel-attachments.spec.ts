// Channel attachment validation and size limits.
import { expect, it } from 'vitest'
import { MAX_CHANNEL_ATTACHMENT_BYTES, MAX_CHANNEL_VIDEO_BYTES } from '@wrenyard/protocol/channel'
import { MAX_TICKET_ATTACHMENTS_PER_UPLOAD } from '@wrenyard/protocol/common'
import { checkChannelFileSize, prepareChannelUpload, restoreChannelAttachments } from '../lib/daemon/services/channel-attachments.mts'

it.each(['../report.txt', 'a\\report.txt', '.hidden.txt', 'output\r\n.txt', 'a:b.txt', 'x'.repeat(97) + '.txt'])('rejects unsafe filename %j before staging', async name => {
  await expect(prepareChannelUpload(name, 'YQ==')).rejects.toThrow(/filename/)
})

it.each([['file.md', 'text/markdown', MAX_CHANNEL_ATTACHMENT_BYTES], ['movie.mp4', 'video/mp4', MAX_CHANNEL_VIDEO_BYTES]] as const)(
  'enforces the same inclusive limit on upload and restore for %s', (name, mime, bytes) => {
    const file = { name, mime, bytes, sha256: 'a'.repeat(64) }
    expect(() => checkChannelFileSize(name, bytes)).not.toThrow()
    expect(() => checkChannelFileSize(name, bytes + 1)).toThrow(/MiB/)
    expect(restoreChannelAttachments([file])).toEqual([file])
    expect(restoreChannelAttachments([{ ...file, bytes: bytes + 1 }])).toBeUndefined()
  })

it('rejects corrupt payloads, invalid dimensions and overfull messages', async () => {
  for (const [name, data] of [['notes.txt', 'YQ='], ['archive.zip', 'YQ=='], ['clip.mp4', 'YQ=='], ['log.txt', 'AA==']]) {
    await expect(prepareChannelUpload(name, data)).rejects.toMatchObject({ code: 'invalid_attachment' })
  }
  const image = { name: 'shot.png', mime: 'image/png', bytes: 12, sha256: 'b'.repeat(64) }
  expect(restoreChannelAttachments([image])).toBeUndefined()
  expect(restoreChannelAttachments([{ ...image, height: 1, width: 0 }])).toBeUndefined()
  expect(restoreChannelAttachments(Array(MAX_TICKET_ATTACHMENTS_PER_UPLOAD + 1).fill({ ...image, width: 1, height: 1 }))).toBeUndefined()
})
