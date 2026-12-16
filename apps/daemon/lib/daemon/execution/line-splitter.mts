import { StringDecoder } from 'node:string_decoder'

/**
 * Splits a UTF-8 byte stream into LF-terminated lines in time linear to the
 * bytes read. The pieces of a line that has not ended yet are kept as they
 * arrive and are joined only once the line break arrives, so a child process
 * that keeps printing one huge line cannot stall the event loop with repeated
 * rescans and copies of everything received so far.
 */
export class LineSplitter {
  private readonly decoder = new StringDecoder('utf8')
  private readonly parts: string[] = []

  constructor(private readonly onLine: (line: string) => void) {}

  /** Decodes one chunk and emits every line it completes. */
  write(chunk: Buffer): void {
    const piece = this.decoder.write(chunk)
    let start = 0
    let newline = piece.indexOf('\n')
    while (newline >= 0) {
      this.parts.push(piece.slice(start, newline))
      this.onLine(this.parts.join(''))
      this.parts.length = 0
      start = newline + 1
      newline = piece.indexOf('\n', start)
    }
    if (start < piece.length) this.parts.push(start > 0 ? piece.slice(start) : piece)
  }

  /** Emits the closing line of the stream when it has no line break. */
  end(): void {
    const tail = this.decoder.end()
    if (tail) this.parts.push(tail)
    if (this.parts.length) this.onLine(this.parts.join(''))
    this.parts.length = 0
  }
}
