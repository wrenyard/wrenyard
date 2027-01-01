import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { AgentToolDefinition } from '../../daemon/execution/contract.mts'

export interface WorkerEvidenceConfig {
  readonly evidenceDir: string
  readonly acIds: readonly string[]
  readonly worktree?: string
  readonly tempDir?: string
}

export interface WorkerEvidenceResult {
  readonly ok: true
  readonly ac?: string
  readonly name: string
  readonly bytes: number
  readonly sha256: string
}

const MEDIA_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mov', '.webm'])

export const WORKER_EVIDENCE_TOOL_SPEC = {
  name: 'evidence',
  description: 'Submit a product screenshot or video with its Markdown description. The archive location is managed automatically.',
  parameters: {
    type: 'object',
    additionalProperties: false,
    required: ['file', 'description'],
    properties: {
      file: { type: 'string' },
      description: { type: 'string' },
      ac: { type: 'string' },
      name: { type: 'string' },
    },
  },
} as const

function fail(message: string): never {
  throw new Error(message)
}

function inside(root: string, path: string): boolean {
  const name = relative(root, path)
  return Boolean(name) && name !== '..' && !name.startsWith(`..${sep}`) && !isAbsolute(name)
}

async function allowedSourcePath(file: string, worktree: string, evidenceDir: string, tempDir?: string): Promise<{ source: string; normalized: string }> {
  const source = isAbsolute(file) ? file : resolve(worktree, file)
  const normalized = await realpath(source).catch(() => fail('Evidence source must be an existing regular file.'))
  const roots = await Promise.all([worktree, evidenceDir, ...(tempDir ? [tempDir] : [])].map(root => realpath(root)))
  if (!roots.some(root => inside(root, normalized))) {
    fail(tempDir
      ? 'Evidence 文件必须位于单据 evidence 目录、Worker 临时目录或工作树内。'
      : 'Evidence 文件必须位于 Worker 工作树或单据 evidence 目录内。')
  }
  return { source, normalized }
}

function jpegDimensions(bytes: Buffer): { width: number; height: number } | undefined {
  for (let offset = 2; offset + 9 <= bytes.length;) {
    if (bytes[offset] !== 0xff) { offset++; continue }
    const marker = bytes[offset + 1]!
    if (marker === 0xff) { offset++; continue }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd9)) { offset += 2; continue }
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2 || offset + 2 + length > bytes.length) return
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) }
    }
    offset += 2 + length
  }
}

function isoVideo(bytes: Buffer): boolean {
  let offset = 0
  let fileType = false
  let media = false
  while (offset < bytes.length) {
    if (offset + 8 > bytes.length) return false
    const type = bytes.toString('latin1', offset + 4, offset + 8)
    let size = bytes.readUInt32BE(offset)
    let header = 8
    if (size === 1) {
      if (offset + 16 > bytes.length) return false
      const large = bytes.readBigUInt64BE(offset + 8)
      if (large > BigInt(bytes.length - offset)) return false
      size = Number(large)
      header = 16
    } else if (size === 0) size = bytes.length - offset
    if (size < header || offset + size > bytes.length) return false
    if (type === 'ftyp' && size >= header + 8) fileType = true
    if (type === 'moov' || type === 'mdat') media = true
    offset += size
  }
  return fileType && media
}

function mediaFormat(bytes: Buffer, extension: string): 'screenshot' | 'video' {
  if (!MEDIA_EXTENSIONS.has(extension)) fail('Evidence file name must use a supported image or video extension.')
  if (bytes.length === 0) fail('Evidence must be a non-empty regular file.')
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    if (bytes.length < 24 || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') fail('PNG evidence has an invalid header.')
    const width = bytes.readUInt32BE(16)
    const height = bytes.readUInt32BE(20)
    if (!width || !height) fail('PNG evidence has an invalid header.')
    if (!['.png'].includes(extension)) fail('Screenshot type does not match the file name.')
    return 'screenshot'
  }
  if (bytes.length >= 3 && bytes.readUIntBE(0, 3) === 0xffd8ff) {
    const dimensions = jpegDimensions(bytes)
    if (!dimensions || !dimensions.width || !dimensions.height || !['.jpg', '.jpeg'].includes(extension)) fail('Screenshot type does not match the file name.')
    return 'screenshot'
  }
  if (bytes.length >= 12 && bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    if (extension !== '.webp') fail('Screenshot type does not match the file name.')
    return 'screenshot'
  }
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x1a45dfa3 && bytes.includes(Buffer.from('webm')) && bytes.includes(Buffer.from('18538067', 'hex'))) {
    if (extension !== '.webm') fail('Video type does not match the file name.')
    return 'video'
  }
  if (isoVideo(bytes)) {
    if (!['.mp4', '.mov'].includes(extension)) fail('Video type does not match the file name.')
    return 'video'
  }
  fail('Unrecognized acceptance media format.')
}

/** Pure domain implementation of the Worker `evidence` tool (zero driver-specific JS). */
export async function submitWorkerEvidence(
  config: WorkerEvidenceConfig,
  args: unknown,
  signal?: AbortSignal,
): Promise<WorkerEvidenceResult> {
  signal?.throwIfAborted()
  const { evidenceDir, acIds } = config
  const workerWorktree = config.worktree ?? process.cwd()
  const availableAC = () => acIds.length ? `Available AC ids: ${acIds.join(', ')}` : 'Available AC ids: none'

  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('Supply file and description to evidence.')
  const record = args as Record<string, unknown>
  const fields = Object.keys(record)
  if (fields.some(field => !['file', 'description', 'ac', 'name'].includes(field))) fail('Evidence accepts file, description, ac and name only.')
  if (typeof record.file !== 'string' || !record.file.trim() || typeof record.description !== 'string' || !record.description.trim()) {
    fail('Evidence requires a file and a Markdown description.')
  }
  if (record.description.length > 64 * 1024) fail('Evidence description exceeds 64 KiB.')
  if (record.ac !== undefined && (typeof record.ac !== 'string' || !record.ac.trim())) fail('AC id must be a non-empty string.')

  let bound: string | undefined
  if (acIds.length) {
    bound = typeof record.ac === 'string' ? record.ac : undefined
    if (bound === undefined && acIds.length === 1) bound = acIds[0]
    if (bound === undefined) fail(`Specify an ac id for this ticket. ${availableAC()}`)
    if (!acIds.includes(bound)) fail(`Unknown ac id. ${availableAC()}`)
  } else if (record.ac !== undefined) {
    fail(`This ticket declares no AC item. ${availableAC()}`)
  }

  const sourcePath = await allowedSourcePath(record.file, workerWorktree, evidenceDir, config.tempDir)
  const sourceInfo = await lstat(sourcePath.source).catch(() => undefined)
  if (!sourceInfo || !sourceInfo.isFile() || sourceInfo.isSymbolicLink()) {
    fail('Evidence source must be an existing regular file and must not be a symbolic link.')
  }
  if (sourceInfo.size === 0) fail('Evidence must be a non-empty regular file.')

  const name = record.name === undefined ? basename(sourcePath.normalized) : record.name
  if (typeof name !== 'string' || !name || basename(name) !== name || name === '.' || name === '..' || /[\\/]/.test(name)) {
    fail('Evidence name must be a plain file name.')
  }
  const extension = extname(name).toLowerCase()
  const bytes = await readFile(sourcePath.normalized)
  mediaFormat(bytes, extension)
  signal?.throwIfAborted()

  const target = bound ? join(evidenceDir, 'ac', bound) : evidenceDir
  await mkdir(target, { recursive: true })
  const destination = join(target, name)
  const markdown = join(target, `${name.slice(0, -extension.length)}.md`)
  const mediaTemp = join(target, `.${randomUUID()}.media.tmp`)
  const markdownTemp = join(target, `.${randomUUID()}.markdown.tmp`)
  try {
    await writeFile(mediaTemp, bytes, { flag: 'wx' })
    await writeFile(markdownTemp, `${record.description.trim()}\n`, { flag: 'wx' })
    signal?.throwIfAborted()
    await rename(markdownTemp, markdown)
    await rename(mediaTemp, destination)
  } catch (error) {
    await rm(mediaTemp, { force: true })
    await rm(markdownTemp, { force: true })
    throw error
  }
  return {
    ok: true,
    ...(bound ? { ac: bound } : {}),
    name,
    bytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
}

/** Build a declarative `AgentToolDefinition` for submitting worker evidence. */
export function createWorkerEvidenceTool(config: WorkerEvidenceConfig): AgentToolDefinition {
  return {
    ...WORKER_EVIDENCE_TOOL_SPEC,
    execute: (args, { signal }) => submitWorkerEvidence(config, args, signal),
  }
}
