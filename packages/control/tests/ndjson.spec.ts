// Regression: the IPC control channel delivers a large frame in several socket
// chunks and a chunk boundary can fall inside a multibyte UTF-8 character.
// Decoding every chunk on its own replaced the split bytes with U+FFFD, so a
// large Chinese document read through workspace.doc.read came back corrupted.
import { describe, expect, it } from 'vitest'
import { createFrameDecoder, encodeFrame } from '../src/transport/ndjson.ts'

describe('NDJSON frame decoder', () => {
  it('keeps a multibyte character intact when a chunk boundary falls inside it', () => {
    const message = { jsonrpc: '2.0', id: 1, result: { content: 'é中文😀 结束' } }
    const bytes = Buffer.from(encodeFrame(message), 'utf8')
    const decode = (chunks: Buffer[]): unknown[] => {
      const messages: unknown[] = []
      const decoder = createFrameDecoder({ onMessage: (decoded) => messages.push(decoded) })
      for (const chunk of chunks) decoder.write(chunk)
      return messages
    }
    // Every two-chunk split: inside 2-, 3- and 4-byte characters, between characters and around the newline.
    for (let offset = 1; offset < bytes.length; offset += 1) {
      expect(decode([bytes.subarray(0, offset), bytes.subarray(offset)]), `split at byte ${offset}`).toEqual([message])
    }
    // One byte per chunk leaves several incomplete characters pending in a row.
    expect(decode(Array.from(bytes, (byte) => Buffer.of(byte)))).toEqual([message])
  })
})
