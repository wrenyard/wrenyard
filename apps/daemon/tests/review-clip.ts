import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll } from 'vitest'

let directory: string | undefined
afterAll(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
})

// Generate four frames of a test pattern in a seekable WebM so the muxer writes its duration.
export function reviewClipPath(): string {
  if (!directory) {
    directory = mkdtempSync(join(tmpdir(), 'review-clip-'))
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=160x90:rate=6',
      '-frames:v', '4', '-c:v', 'libvpx-vp9', join(directory, 'clip.webm')])
  }
  return join(directory, 'clip.webm')
}
