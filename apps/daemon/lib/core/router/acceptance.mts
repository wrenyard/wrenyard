import { spawnBatch } from '@wrenyard/execution'
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, lstat, opendir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, sep } from 'node:path'
import { Worker } from 'node:worker_threads'
import type * as Zlib from 'node:zlib'
import { isCommitHistoryMedia } from '@wrenyard/protocol/common'
import { ensureEvidenceDirectoryAsync, evidenceArchivePath, workerMediaPath } from './worker-context.mts'
import { mergeEnv, projectCommandEnv } from '../project/env.mts'
import { isMissing } from '../workspace/file-io.mts'
import { evidenceFingerprint, invalidEvidence, verifyAcceptanceArtifact } from './acceptance-artifact.mts'
import { deriveEvidence, derivedDirectory } from './evidence-derivatives.mts'
import type { EvidencePrograms } from './evidence-programs.mts'
import { atomicWriteAsync } from '../ticket/persistence.mts'
import { portableTicketText } from '../ticket/portable-text.mts'
import { TicketError, type AcceptanceArtifactMeta, type SpecTestItem, type Ticket } from '../ticket/types.mts'
import type { Lease } from '../resources/budget-manager.mts'
import { RunRegistry } from '../../daemon/execution/run-registry.mts'
import { boundWindowsOutputDrain, childHasExited, closeExitedWindowsOutput } from '../../adapters/shell/process.mts'
import { signalChildGroup } from '../resources/managed-bash/process-groups.mts'
import { spawnCommand } from '../../adapters/shell/shell.mts'

export interface AcceptanceRun {
  workspace: string
  ref: string
  todoId?: string
  signal?: AbortSignal
}

export type CommandOutput = (stream: 'out' | 'err', text: string) => void

export { verifyAcceptanceArtifact, verifyEvidenceSourcePath, type VerifiedArtifact } from './acceptance-artifact.mts'

// Printable ASCII in code-point order. Five column masks per 8x16 cell,
// Low bit at the top. The last scanline is reserved for descenders.
const font = Buffer.from([
  '0000000000 00005f0000 0007000700 147f147f14 242a7f2a12 2313086462 3649552250 0005030000', // space through apostrophe
  '001c224100 0041221c00 14083e0814 08083e0808 0050300000 0808080808 0060600000 2010080402', // ( through /
  '3e5149453e 00427f4000 4261514946 2141454b31 1814127f10 2745454539 3c4a494930 0171090503', // 0 through 7
  '3649494936 064949291e 0036360000 0056360000 0814224100 1414141414 0041221408 0201510906', // 8 through ?
  '324979413e 7e1111117e 7f49494936 3e41414122 7f4141221c 7f49494941 7f09090901 3e4149497a', // @ through G
  '7f0808087f 00417f4100 2040413f01 7f08142241 7f40404040 7f020c027f 7f0408107f 3e4141413e', // H through O
  '7f09090906 3e4151215e 7f09192946 4649494931 01017f0101 3f4040403f 1f2040201f 3f4038403f', // P through W
  '6314081463 0304780403 6151494543 007f414100 0204081020 0041417f00 0402010204 4040404040', // X through underscore
  '0001020400 2054545478 7f48444438 3844444420 384444487f 3854545418 087e090102 18a4a4a47c', // grave through g
  '7f08040478 00447d4000 4080847d00 7f10284400 00417f4000 7c04180478 7c08040478 3844444438', // h through o
  'fc24242418 18242418fc 7c08040408 4854545420 043f444020 3c4040207c 1c2040201c 3c4030403c', // p through w
  '4428102844 1ca0a0a07c 4464544c44 0008364100 00007f0000 0041360800 0804081008', // x through tilde
].join('').replaceAll(' ', ''), 'hex')

const columns = 80
const maxRows = 120
function terminalRows(lines: string[], asciiOnly = process.platform !== 'darwin'): string[] {
  const rows: string[] = []
  let segmenter: Intl.Segmenter | undefined
  for (const line of lines) {
    const text = asciiOnly ? line.replace(/[^ -~]/gu, '?') : line.replace(/\p{Cc}/gu, '?')
    if (/[^ -~]/u.test(text)) {
      // Keep combining marks and joined emoji with their base character at a wrap.
      segmenter ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
      let row = ''
      let cells = 0
      for (const { segment } of segmenter.segment(text)) {
        if (cells === columns) {
          rows.push(row)
          row = ''
          cells = 0
        }
        row += segment
        cells++
      }
      rows.push(row)
    } else {
      for (let start = 0; start < Math.max(text.length, 1); start += columns) rows.push(text.slice(start, start + columns))
    }
  }
  return rows.slice(-maxRows)
}

function renderNativePng(script: string, input: string, signal?: AbortSignal): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawnBatch('/usr/bin/osascript', ['-l', 'JavaScript', '-e', script], { stdio: ['pipe', 'pipe', 'ignore'], signal }, 'evidence')
    const chunks: Buffer[] = []
    const maxBytes = 32 * 1024 * 1024
    let bytes = 0
    let failure: Error | undefined
    let settled = false
    const finish = (value?: Buffer, error?: Error) => {
      if (settled) return
      settled = true
      if (error) reject(error)
      else resolve(value!)
    }
    child.once('error', error => {
      failure ??= error
      finish(undefined, failure)
    })
    child.stdin!.on('error', error => { failure ??= error })
    child.stdout!.on('data', (chunk: Buffer) => {
      if (settled || failure) return
      bytes += chunk.length
      if (bytes > maxBytes) {
        failure = new Error('Terminal PNG exceeds the native renderer output limit.')
        child.kill()
      } else chunks.push(chunk)
    })
    child.once('close', code => {
      if (failure || code !== 0) finish(undefined, failure ?? new Error('Native terminal renderer failed.'))
      else finish(Buffer.concat(chunks, bytes))
    })
    child.stdin!.end(input)
  })
}

export async function renderTerminalPng(lines: string[], options: { scale?: number; signal?: AbortSignal } = {}): Promise<Buffer> {
  const scale = options.scale ?? 2
  if (!Number.isInteger(scale) || scale < 2 || scale > 4) throw new RangeError('Terminal scale must be an integer from 2 to 4.')
  const margin = 16
  const width = columns * 8 * scale + 2 * margin
  const { signal } = options
  signal?.throwIfAborted()
  let rows = terminalRows(lines)
  if (process.platform === 'darwin' && rows.some(row => /[^ -~]/u.test(row))) {
    // Pass terminal output as data on stdin. Cocoa shapes each row with system font fallback.
    const script = `
      ObjC.import('Cocoa')
      function run() {
        const data = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile
        const { rows, scale, margin, width } = JSON.parse(ObjC.unwrap($.NSString.alloc.initWithDataEncoding(data, $.NSUTF8StringEncoding)))
        const gray = value => $.NSColor.colorWithDeviceRedGreenBlueAlpha(value / 255, value / 255, value / 255, 1)
        const attrs = $.NSMutableDictionary.dictionary
        attrs.setObjectForKey($.NSFont.monospacedSystemFontOfSizeWeight(12 * scale, 0), $.NSFontAttributeName)
        attrs.setObjectForKey(gray(232), $.NSForegroundColorAttributeName)
        const strings = rows.map(row => $.NSAttributedString.alloc.performSelectorWithObjectWithObject('initWithString:attributes:', $(row), attrs))
        const lineHeight = 16 * scale
        const height = Math.max(360, rows.length * lineHeight + 2 * margin)
        const pixelsWide = Math.max(width, ...strings.map(str => Math.ceil(str.size.width) + 2 * margin))
        const bitmap = $.NSBitmapImageRep.alloc.initWithBitmapDataPlanesPixelsWidePixelsHighBitsPerSampleSamplesPerPixelHasAlphaIsPlanarColorSpaceNameBytesPerRowBitsPerPixel(
          null, pixelsWide, height, 8, 4, true, false, $.NSDeviceRGBColorSpace, 0, 0)
        const ctx = $.NSGraphicsContext.graphicsContextWithBitmapImageRep(bitmap)
        $.NSGraphicsContext.saveGraphicsState
        $.NSGraphicsContext.setCurrentContext(ctx)
        gray(26).setFill
        $.NSRectFill($.NSMakeRect(0, 0, pixelsWide, height))
        strings.forEach((str, index) => str.drawAtPoint($.NSMakePoint(margin, height - margin - (index + 1) * lineHeight)))
        ctx.flushGraphics
        $.NSGraphicsContext.restoreGraphicsState
        const png = bitmap.representationUsingTypeProperties($.NSBitmapImageFileTypePNG, $.NSDictionary.dictionary)
        $.NSFileHandle.fileHandleWithStandardOutput.writeData(png)
      }`
    try {
      return await renderNativePng(script, JSON.stringify({ rows, scale, margin, width }), signal)
    } catch {
      signal?.throwIfAborted()
      rows = terminalRows(lines, true)
    }
  }
  const image = await new Promise<Buffer>((resolve, reject) => {
    // The daemon ships as a single bundle, so the worker receives its own entry source.
    const source = `
      import { workerData, parentPort } from 'node:worker_threads'
      import * as zlib from 'node:zlib'
      parentPort.postMessage((${encodeAsciiPng})(workerData, zlib))
    `
    const worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(source)}`), { workerData: { rows, scale, margin, width, font } })
    worker.once('message', (bytes: Uint8Array) => resolve(Buffer.from(bytes)))
    worker.once('error', reject)
    worker.once('exit', code => reject(new Error(`PNG worker exited with code ${code} before returning an image.`)))
  })
  signal?.throwIfAborted()
  return image
}

function encodeAsciiPng({ rows, scale, margin, width, font }: {
  rows: string[]; scale: number; margin: number; width: number; font: Uint8Array
}, { crc32, deflateSync }: Pick<typeof Zlib, 'crc32' | 'deflateSync'>): Buffer {
  const height = Math.max(360, rows.length * 16 * scale + 2 * margin)
  // Grayscale: one filter byte followed by one intensity byte per pixel.
  const stride = width + 1
  const pixels = Buffer.alloc(stride * height, 26)
  for (let y = 0; y < height; y++) pixels[y * stride] = 0
  for (const [row, text] of rows.entries()) {
    for (let col = 0; col < text.length; col++) {
      const glyph = (text.charCodeAt(col) - 32) * 5
      for (let x = 0; x < 5; x++) {
        for (let y = 0; y < 8; y++) {
          if (!(font[glyph + x] & (1 << y))) continue
          const left = margin + (col * 8 + x + 1) * scale
          const top = margin + (row * 16 + 2 * y + 1) * scale
          const inkHeight = y === 7 ? scale : 2 * scale
          for (let dy = 0; dy < inkHeight; dy++) {
            const start = (top + dy) * stride + 1 + left
            pixels.fill(232, start, start + scale)
          }
        }
      }
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  const chunks = [Buffer.from('89504e470d0a1a0a', 'hex')]
  for (const [type, data] of [['IHDR', header], ['IDAT', deflateSync(pixels, { level: 1 })], ['IEND', Buffer.alloc(0)]] as const) {
    const chunk = Buffer.alloc(data.length + 12)
    chunk.writeUInt32BE(data.length)
    chunk.write(type, 4, 'ascii')
    data.copy(chunk, 8)
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4)
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

interface CommandResult { exit: string; passed: boolean; output: string; outputLength: number; matched: boolean }

/** The one ceiling for every ticket spec test, project CI and acceptance command. There is no timeout setting. */
export const CI_COMMAND_TIMEOUT_MS = 3_600_000

export function acceptanceBusy(): TicketError {
  return new TicketError('acceptance_busy', 'Router acceptance capacity is temporarily unavailable.')
}

export async function runCommand(cwd: string, command: string, expected: string[] = [], env = process.env, timeoutMs = CI_COMMAND_TIMEOUT_MS,
  lease?: Lease, run?: AcceptanceRun, onOutput?: CommandOutput): Promise<CommandResult> {
  const signal = run?.signal
  signal?.throwIfAborted()
  if (lease && !lease.active) throw new Error('The acceptance resource lease expired.')
  const registry = new RunRegistry()
  const record = run && await registry.startAcceptance(run.workspace, `acceptance-${randomUUID()}`, run.ref, cwd)
  let removable = true
  try {
    signal?.throwIfAborted()
    if (lease && !lease.startCi()) throw acceptanceBusy()
    const launch = spawnCommand(command, { cwd, env, gated: true, work: 'ci', beforeFallback: () => {
      signal?.throwIfAborted()
      if (lease && !lease.active) throw acceptanceBusy()
    } })
    const { child, gated, release } = launch instanceof Promise ? await launch : launch
    boundWindowsOutputDrain(child)
    let killing: Promise<void> | undefined
    let rejectTermination: (error: unknown) => void
    const terminationFailed = new Promise<never>((_, reject) => { rejectTermination = reject })
    const killGroup = () => {
      if (closeExitedWindowsOutput(child)) return
      killing ??= signalChildGroup(child, 'SIGKILL').then(sent => {
        if (!sent) throw new Error('Could not terminate the acceptance command tree.')
      }).catch(error => {
        removable = false
        rejectTermination(error)
      })
    }
    child.stdin?.on('error', () => {})
    const closed = new Promise<{ code: number | null; exitSignal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject)
      child.once('close', (code, exitSignal) => resolve({ code, exitSignal }))
    })
    const outcome = Promise.race([closed, terminationFailed])
    void outcome.catch(() => {})
    signal?.addEventListener('abort', killGroup, { once: true })
    if (process.platform !== 'win32') child.once('exit', killGroup)
    const missing = new Set(expected.filter(Boolean).map(text => text.replaceAll('\r\n', '\n')))
    const tailSize = expected.reduce((size, text) => Math.max(size, text.length), 16 * 1024)
    // A normalized LF may occupy two raw characters, even across consecutive chunks.
    const matchSize = expected.reduce((size, text) => Math.max(size, text.length * 2), 0)
    let matchTail = ''
    let output = ''
    let outputLength = 0
    let timedOut = false
    let timeout: NodeJS.Timeout | undefined
    function scheduleTimeout(ms: number) {
      if (ms > 2_147_483_647) {
        timeout = setTimeout(() => scheduleTimeout(ms - 2_147_483_647), 2_147_483_647)
        return
      }
      timeout = setTimeout(() => {
        timedOut = true
        killGroup()
      }, ms)
    }
    function match(raw: string) {
      const normalized = raw.replaceAll('\r\n', '\n')
      for (const text of missing) if (normalized.includes(text)) missing.delete(text)
    }
    function append(chunk: string) {
      outputLength += chunk.length
      output = (output + chunk).slice(-tailSize)
      if (!missing.size) return
      const raw = matchTail + chunk
      // Wait for the next chunk before treating a trailing CR as a literal character.
      match(raw.endsWith('\r') ? raw.slice(0, -1) : raw)
      matchTail = raw.slice(-matchSize)
    }
    child.stdout?.setEncoding('utf8').on('data', (chunk: string) => { append(chunk); onOutput?.('out', chunk) })
    child.stderr?.setEncoding('utf8').on('data', (chunk: string) => { append(chunk); onOutput?.('err', chunk) })
    let detach: (() => void) | undefined
    try {
      scheduleTimeout(timeoutMs)
      if (signal?.aborted) killGroup()
      if (child.pid && !signal?.aborted) {
        if (run && record) {
          try { await registry.running(run.workspace, record, child) } catch (error) {
            if (!timedOut && !signal?.aborted && (gated || !childHasExited(child))) throw error
          }
        }
        if (!timedOut && !signal?.aborted) detach = lease?.attach(child.pid)
      }
      if (!signal?.aborted && !timedOut) release()
      const { code, exitSignal } = await outcome
      await killing
      if (!removable) await terminationFailed
      signal?.throwIfAborted()
      if (missing.size && matchTail.endsWith('\r')) match(matchTail)
      return { exit: timedOut ? 'timeout' : String(code ?? exitSignal), passed: !timedOut && code === 0,
        output, outputLength, matched: missing.size === 0 }
    } catch (error) {
      child.stdin?.destroy()
      killGroup()
      await killing
      if (removable) await closed.catch(() => {})
      signal?.throwIfAborted()
      throw error
    } finally {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', killGroup)
      detach?.()
    }
  } finally {
    if (run && record && removable) await registry.remove(run.workspace, record.run_id, record)
  }
}

export type SpecResult = Pick<SpecTestItem, 'id' | 'status' | 'evidence'> & {
  failureOutput?: { text: string; start: number; originalLength: number }
}

export async function runSpecTests(worktree: string, specTests: SpecTestItem[], lease?: Lease,
  run?: AcceptanceRun, execute = (command: string, timeout: number) => runCommand(worktree, command, [], process.env, timeout, lease, run)): Promise<SpecResult[]> {
  const results: SpecResult[] = []
  for (const { id, command } of specTests) {
    run?.signal?.throwIfAborted()
    if (!command?.trim()) {
      results.push({ id, status: 'pending', evidence: 'No command supplied.' })
      continue
    }
    let outcome: CommandResult
    try {
      outcome = await execute(command, CI_COMMAND_TIMEOUT_MS)
    } catch (error) {
      run?.signal?.throwIfAborted()
      if (error instanceof TicketError) throw error
      results.push({ id, status: 'failed', evidence: 'Shell command could not be executed.' })
      continue
    }
    const { exit, passed, output, outputLength } = outcome
    const result: SpecResult = { id, status: passed ? 'passed' : 'failed', evidence: `exit ${exit}` }
    if (!passed) {
      const raw = output.replace(/\r?\n$/, '')
      const lastLines = raw.split('\n').slice(-40).join('\n')
      result.failureOutput = { text: portableTicketText(lastLines, worktree), start: outputLength - output.length + raw.length - lastLines.length, originalLength: outputLength }
    }
    results.push(result)
  }
  return results
}

async function evidenceFiles(dir: string, evidenceRoot: string, signal?: AbortSignal) {
  const files = new Map<string, string>()
  const subdirs = ['']
  while (subdirs.length) {
    const subdir = subdirs.pop()!
    for await (const entry of await opendir(join(dir, subdir))) {
      signal?.throwIfAborted()
      if (!subdir && entry.name === derivedDirectory) continue
      // A legacy first round shares its root with all later attempts and the inbox.
      if (!subdir && dir === evidenceRoot && (entry.name === 'current' || /^attempt-\d+(?:-(?:round|repair)-\d+)?$/.test(entry.name))) continue
      const name = join(subdir, entry.name)
      if (entry.isDirectory()) subdirs.push(name)
      if ((!entry.isFile() && !entry.isSymbolicLink()) || !/\.(?:png|jpe?g|webp|mp4|mov|webm)$/i.test(name) || isCommitHistoryMedia(name)) continue
      const stat = await lstat(join(dir, name), { bigint: true })
      files.set(name, evidenceFingerprint(stat))
    }
  }
  return files
}

async function archiveFile(source: string, destination: string, fingerprint: string) {
  const temporary = join(dirname(destination), `.${randomUUID()}.tmp`)
  await copyFile(source, temporary, constants.COPYFILE_EXCL)
  try {
    if (await realpath(source) !== source || evidenceFingerprint(await lstat(source, { bigint: true })) !== fingerprint) {
      invalidEvidence('Evidence changed during archival.')
    }
    await rename(temporary, destination)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

async function evidenceStat(file: string) {
  return lstat(file, { bigint: true }).catch(error => {
    if (!isMissing(error)) throw error
  })
}

interface PendingMedia { name: string; sourceName: string; fingerprint: string; sha256: string }

async function archiveMedia(inbox: string, archive: string, { name, sourceName, fingerprint, sha256 }: PendingMedia, signal?: AbortSignal) {
  const directory = await ensureEvidenceDirectoryAsync(dirname(join(archive, name)))
  const destination = join(directory, basename(name))
  // Publish the media last. Its presence means a retry can reuse the completed pair.
  if (await evidenceStat(destination)) {
    const existing = await verifyAcceptanceArtifact(destination, directory, { path: destination, signal })
    if (existing.sha256 !== sha256) invalidEvidence('Evidence already archived for this round has different content.')
    return
  }
  const markdown = name.slice(0, -extname(name).length) + '.md'
  const description = join(inbox, sourceName.slice(0, -extname(sourceName).length) + '.md')
  const info = await evidenceStat(description)
  if (info) {
    if (!info.isFile() || info.size > 64 * 1024 || await realpath(description) !== description) {
      invalidEvidence('Invalid evidence description.')
    }
    await archiveFile(description, join(directory, basename(markdown)), evidenceFingerprint(info))
  }
  await archiveFile(join(inbox, sourceName), destination, fingerprint)
}

async function captureBaseline(path: string) {
  try { return new Map(JSON.parse(await readFile(path, 'utf8')) as [string, string][]) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw new TicketError('invalid_file', `Cannot read ${path}: ${error}`)
  }
}

interface CaptureInput {
  ticket: Pick<Ticket, 'key' | 'acceptance'> & Partial<Pick<Ticket, 'e2e' | 'project' | 'meta'>>
  todoId: string
  worktree: string
  attempt: number
  round: number
  visualFallback?: AsyncIterable<string> | Iterable<string>
  freshMediaRequired?: boolean
  programs?: EvidencePrograms
  lease?: Lease
  run?: AcceptanceRun
}

const cliRendering = /^cli-[a-f0-9]{64}\.png$/

export function hasProductMedia(artifacts: AcceptanceArtifactMeta[]): boolean {
  return artifacts.some(artifact => !cliRendering.test(artifact.uri.slice(artifact.uri.lastIndexOf('/') + 1)))
}

export async function captureAcceptance({ ticket, todoId, worktree, attempt, round, visualFallback, freshMediaRequired, programs, lease, run }: CaptureInput): Promise<AcceptanceArtifactMeta[] | { code: 'acceptance_failed'; detail: string }> {
  const failed = (detail: string) => ({ code: 'acceptance_failed', detail } as const)
  const missing = '截图缺失。请为当前候选保存产品截图或演示视频。'
  const spec = ticket.acceptance
  const custom = spec?.mode === 'custom'
  const command = spec?.command
  if ((custom || command !== undefined || spec?.expect_output.length) && !command?.trim()) return failed('Acceptance command is empty.')
  try {
    const signal = run?.signal
    signal?.throwIfAborted()
    const evidenceDir = workerMediaPath(ticket.key, todoId)
    const evidenceRoot = dirname(evidenceDir)
    const archive = evidenceArchivePath(evidenceRoot, attempt, round)
    const inbox = await ensureEvidenceDirectoryAsync(evidenceDir)
    const root = dirname(inbox)
    const checkDirectory = async (dir: string) => {
      const location = relative(evidenceRoot, dir)
      if (location === '..' || location.startsWith(`..${sep}`) || isAbsolute(location)) {
        invalidEvidence('Evidence must be inside the ticket evidence directory.')
      }
      const media = join(root, location)
      if (await realpath(dir) !== media) invalidEvidence('Evidence directory must not be a symbolic link.')
      return media
    }
    const checkpoint = join(evidenceDir, '.capture.json')
    const baseline = run && await captureBaseline(checkpoint)
    const before = custom || baseline ? await evidenceFiles(evidenceDir, evidenceRoot, signal) : undefined
    if (run && custom && !baseline && before) await atomicWriteAsync(checkpoint, `${JSON.stringify([...before], null, 2)}\n`)
    let rendered: string | undefined
    if (command) {
      const env = mergeEnv(run ? await projectCommandEnv(run.workspace, ticket.project, worktree, ticket.meta?.worktree_id) : process.env,
        { WRENYARD_EVIDENCE_DIR: evidenceDir, WRENYARD_WORKTREE_DIR: worktree })
      const result = await runCommand(worktree, command, spec?.expect_output, env, CI_COMMAND_TIMEOUT_MS, lease, run)
      signal?.throwIfAborted()
      await ensureEvidenceDirectoryAsync(evidenceDir)
      if (!result.passed) return failed(`Acceptance command exited with ${result.exit}.`)
      if (!result.matched) return failed('Expected text is missing from acceptance output.')
      if (!custom && !/\bgit\s+log\b/i.test(command) && !/^commit [a-f\d]{7,64}\b/im.test(result.output)) {
        const rows = terminalRows(result.output.trimEnd().split(/\r?\n/))
        const image = await renderTerminalPng([`$ ${command}`, ...rows], { signal })
        rendered = `cli-${createHash('sha256').update(image).digest('hex')}.png`
        const directory = await checkDirectory(evidenceDir)
        try { await writeFile(join(directory, rendered), image, { flag: 'wx' }) } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
        }
      }
    }
    const pending: PendingMedia[] = []
    const e2eIds = new Set((ticket.e2e ?? []).map(item => item.id))
    const normalizedEvidenceName = (name: string) => {
      const parts = name.split(sep)
      return parts.length > 1 && e2eIds.has(parts[0]!) ? join('e2e', parts[0]!, ...parts.slice(1)) : name
    }
    const collect = async (dir: string, include: (name: string, fingerprint: string) => boolean, terminal?: string) => {
      const media = await checkDirectory(dir)
      const artifacts: AcceptanceArtifactMeta[] = []
      const files = await evidenceFiles(dir, evidenceRoot, signal)
      for (const [name, fingerprint] of files) {
        if (cliRendering.test(name.split(sep).at(-1) ?? '') && name !== terminal) continue
        if (!include(name, fingerprint)) continue
        const file = join(dir, name)
        const allowedRoots = dir === evidenceDir ? [worktree, evidenceDir] : [evidenceRoot]
        const verified = await verifyAcceptanceArtifact(file, dir, { directory: media, path: join(media, name), captureFingerprint: fingerprint, allowedRoots, signal })
        if (name === terminal && name !== `cli-${verified.sha256}.png`) invalidEvidence('Rendered acceptance evidence has changed.')
        const storedName = dir === evidenceDir ? normalizedEvidenceName(name) : name
        if (dir === evidenceDir) pending.push({ name: storedName, sourceName: name, fingerprint, sha256: verified.sha256 })
        const stored = dir === evidenceDir ? join(archive, storedName) : file
        const uri = `state://evidence/${ticket.key}/${todoId}/${relative(evidenceRoot, stored).split(sep).join('/')}`
        artifacts.push({ ...verified, uri })
      }
      return artifacts
    }
    let captured = false
    const artifacts = await collect(evidenceDir, (name, fingerprint) => {
      // Ignore partial output from an interrupted capture unless this command rewrote it.
      if (baseline && before?.get(name) === fingerprint && baseline.get(name) !== fingerprint) return false
      if (before?.get(name) !== fingerprint) captured = true
      return true
    }, rendered)
    const hasCurrentMedia = hasProductMedia(artifacts)
    if (custom && !captured) return failed(`${visualFallback && !hasCurrentMedia ? `${missing} ` : ''}Custom command produced no verified media.`)
    if (freshMediaRequired && !hasCurrentMedia) return failed('Rework requires fresh product screenshots or video in the current evidence directory.')
    if (visualFallback && !hasCurrentMedia) {
      // An earlier round's media is found through Git, so the fallback may be produced asynchronously.
      for await (const dir of visualFallback) {
        if (!await evidenceStat(dir)) continue
        const baseline = await captureBaseline(join(await checkDirectory(dir), '.capture.json'))
        const previous = await collect(dir, (name, fingerprint) => !baseline || baseline.get(name) === fingerprint)
        if (!previous.length) continue
        artifacts.push(...previous)
        break
      }
      if (!hasProductMedia(artifacts)) return failed(missing)
    }
    for (const media of pending) {
      signal?.throwIfAborted()
      await archiveMedia(inbox, archive, media, signal)
    }
    await deriveEvidence(ticket.key, evidenceRoot, artifacts, programs, signal)
    signal?.throwIfAborted()
    if (run && (custom || baseline)) {
      await checkDirectory(evidenceDir)
      await rm(checkpoint, { force: true })
    }
    return artifacts
  } catch (error) {
    run?.signal?.throwIfAborted()
    if (error instanceof TicketError && error.code === 'acceptance_busy') throw error
    const detail = error instanceof TicketError ? error.message : 'Could not execute the acceptance command or capture its evidence.'
    return failed(visualFallback ? `${missing} ${detail}` : detail)
  }
}
