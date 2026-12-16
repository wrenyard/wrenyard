import { describe, expect, it } from 'vitest'
import { LineSplitter } from '../lib/daemon/execution/line-splitter.mts'

// Source: workspace report docs/reports/2026-12-10/daemon-cpu-100-pi-stdout-string-flatten.md.
// Pi printing one huge line without a line break held the daemon at 100% CPU: every chunk
// re-scanned and flattened all the text received so far before looking for a line break.

function split(chunks: Buffer[], end = true): string[] {
  const lines: string[] = []
  const splitter = new LineSplitter(line => lines.push(line))
  for (const chunk of chunks) splitter.write(chunk)
  if (end) splitter.end()
  return lines
}

const utf8 = (...chunks: string[]): Buffer[] => chunks.map(chunk => Buffer.from(chunk, 'utf8'))

describe('LineSplitter', () => {
  it('emits every line a chunk completes and keeps the unterminated rest for the next chunk', () => {
    expect(split([...utf8('{"a":1}\n{"b":'), ...utf8('2}\n{"c":3}\n')])).toEqual(['{"a":1}', '{"b":2}', '{"c":3}'])
  })

  it('emits a line that spans several chunks only once its line break arrives', () => {
    const pieces = utf8('{"tex', 't":"hel', 'lo"}')
    expect(split(pieces, false)).toEqual([])
    expect(split([...pieces, ...utf8('\n')], false)).toEqual(['{"text":"hello"}'])
  })

  it('emits an empty line between two consecutive line breaks', () => {
    expect(split(utf8('a\n\nb'))).toEqual(['a', '', 'b'])
  })

  it('keeps the carriage return of a CRLF line so the line still parses as JSON', () => {
    const lines = split(utf8('{"a":1}\r\n{"b":2}\r\n'))
    expect(lines).toEqual(['{"a":1}\r', '{"b":2}\r'])
    expect(lines.map(line => JSON.parse(line))).toEqual([{ a: 1 }, { b: 2 }])
  })

  it('emits the closing line of a stream that ends without a line break', () => {
    expect(split(utf8('first\nsecond'))).toEqual(['first', 'second'])
  })

  it('emits nothing on end when the stream ends right after a line break or is empty', () => {
    expect(split(utf8('first\n'))).toEqual(['first'])
    expect(split([])).toEqual([])
  })

  it('replaces an incomplete closing multi-byte character with replacement characters', () => {
    // The stream ends after the first two of the three bytes of `中`.
    const truncated = Buffer.from('ok\n中', 'utf8').subarray(0, 5)
    expect(split([truncated])).toEqual(['ok', '\uFFFD'])
  })

  it('decodes a multi-byte character cut at every chunk boundary without replacement characters', () => {
    const bytes = Buffer.from('{"text":"中文😀"}\n{"text":"日本語🇯🇵"}\n', 'utf8')
    const expected = ['{"text":"中文😀"}', '{"text":"日本語🇯🇵"}']
    for (let cut = 0; cut <= bytes.length; cut++) {
      expect(split([bytes.subarray(0, cut), bytes.subarray(cut)])).toEqual(expected)
    }
  })

  it('decodes a stream that arrives one byte at a time', () => {
    const bytes = Buffer.from('{"text":"中文😀"}\n{"text":"é"}\n', 'utf8')
    const single = Array.from({ length: bytes.length }, (_, index) => bytes.subarray(index, index + 1))
    expect(split(single)).toEqual(['{"text":"中文😀"}', '{"text":"é"}'])
  })
})

describe('LineSplitter with a huge single line', () => {
  const KIB = 1024
  const MIB = 1024 * KIB
  const CHUNK = 64 * KIB
  // A line break only at the very end, delivered in the 64 KiB pieces a pipe reads.
  function line(mebibytes: number): string {
    return `{"type":"message_update","text":"${'x'.repeat(mebibytes * MIB)}"}`
  }

  function elapsed(mebibytes: number): number {
    const text = line(mebibytes)
    const bytes = Buffer.from(text + '\n', 'utf8')
    const lines: string[] = []
    const splitter = new LineSplitter(received => lines.push(received))
    const started = performance.now()
    for (let offset = 0; offset < bytes.length; offset += CHUNK) splitter.write(bytes.subarray(offset, offset + CHUNK))
    splitter.end()
    const spent = performance.now() - started
    expect(lines).toEqual([text])
    return spent
  }

  it('emits a 32 MiB line fed in 64 KiB chunks within a generous time bound', () => {
    expect(elapsed(32)).toBeLessThan(500)
  })

  it('spends time that grows with the line length, not with its square', () => {
    elapsed(2)
    const small = Math.min(elapsed(2), elapsed(2))
    const big = elapsed(32)
    // Linear work grows 16x from 2 MiB to 32 MiB; the rescan it replaces grew about 256x.
    expect(big / small).toBeLessThan(64)
  })
})
