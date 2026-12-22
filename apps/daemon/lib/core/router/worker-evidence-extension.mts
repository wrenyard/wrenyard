import { writeFileSync } from 'node:fs'

/** Write the self-contained evidence tool loaded by a coding Worker Pi process. */
export function writeWorkerEvidenceExtension(path: string, evidenceDir: string, e2eIds: readonly string[], worktree?: string): void {
  const source = `
import { constants } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { basename, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { copyFile, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises'

const evidenceDirectory = ${JSON.stringify(evidenceDir)}
const workerWorktree = ${worktree === undefined ? 'process.cwd()' : JSON.stringify(worktree)}
const e2eIds = ${JSON.stringify([...e2eIds])}
const mediaExtensions = new Set(['.png', '.jpg', '.jpeg', '.webp', '.mp4', '.mov', '.webm'])

function fail(message) { throw new Error(message) }
function availableE2E() { return e2eIds.length ? 'Available E2E ids: ' + e2eIds.join(', ') : 'Available E2E ids: none' }
function abort(signal) { signal?.throwIfAborted() }
function inside(root, path) {
  const name = relative(root, path)
  return !!name && name !== '..' && !name.startsWith('..' + sep) && !isAbsolute(name)
}

async function allowedSourcePath(file) {
  const source = isAbsolute(file) ? file : resolve(process.cwd(), file)
  const normalized = await realpath(source).catch(() => fail('Evidence source must be an existing regular file.'))
  const roots = await Promise.all([workerWorktree, evidenceDirectory].map(root => realpath(root)))
  if (!roots.some(root => inside(root, normalized))) {
    fail('Evidence 文件必须位于 Worker 工作树或单据 evidence 目录内。')
  }
  return { source, normalized }
}

function jpegDimensions(bytes) {
  for (let offset = 2; offset + 9 <= bytes.length;) {
    if (bytes[offset] !== 0xff) { offset++; continue }
    const marker = bytes[offset + 1]
    if (marker === 0xff) { offset++; continue }
    if (marker === 0x01 || marker >= 0xd0 && marker <= 0xd9) { offset += 2; continue }
    const length = bytes.readUInt16BE(offset + 2)
    if (length < 2 || offset + 2 + length > bytes.length) return
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { width: bytes.readUInt16BE(offset + 7), height: bytes.readUInt16BE(offset + 5) }
    }
    offset += 2 + length
  }
}

function isoVideo(bytes) {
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

function mediaFormat(bytes, extension) {
  if (!mediaExtensions.has(extension)) fail('Evidence file name must use a supported image or video extension.')
  if (bytes.length < 1024) fail('Evidence must be a regular file of at least 1024 bytes.')
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    if (bytes.length < 24 || bytes.readUInt32BE(8) !== 13 || bytes.toString('latin1', 12, 16) !== 'IHDR') fail('PNG evidence has an invalid header.')
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
    if (width < 200 || height < 80) fail('PNG evidence requires an IHDR of at least 200 by 80 pixels.')
    if (!['.png'].includes(extension)) fail('Screenshot type or dimensions do not match the expected media.')
    return 'screenshot'
  }
  if (bytes.readUIntBE(0, 3) === 0xffd8ff) {
    const dimensions = jpegDimensions(bytes)
    if (!dimensions || dimensions.width < 200 || dimensions.height < 80 || !['.jpg', '.jpeg'].includes(extension)) fail('Screenshot type or dimensions do not match the expected media.')
    return 'screenshot'
  }
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 12) === 'WEBP') {
    if (extension !== '.webp') fail('Screenshot type or dimensions do not match the expected media.')
    return 'screenshot'
  }
  if (bytes.readUInt32BE(0) === 0x1a45dfa3 && bytes.includes(Buffer.from('webm')) && bytes.includes(Buffer.from('18538067', 'hex'))) {
    if (extension !== '.webm') fail('Video type does not match the file name.')
    return 'video'
  }
  if (isoVideo(bytes)) {
    if (!['.mp4', '.mov'].includes(extension)) fail('Video type does not match the file name.')
    return 'video'
  }
  fail('Unrecognized acceptance media format.')
}

async function submit(args, signal) {
  abort(signal)
  if (!args || typeof args !== 'object' || Array.isArray(args)) fail('Supply file and description to evidence.')
  const fields = Object.keys(args)
  if (fields.some(field => !['file', 'description', 'e2e', 'name'].includes(field))) fail('Evidence accepts file, description, e2e and name only.')
  if (typeof args.file !== 'string' || !args.file.trim() || typeof args.description !== 'string' || !args.description.trim()) fail('Evidence requires a file and a Markdown description.')
  if (args.description.length > 64 * 1024) fail('Evidence description exceeds 64 KiB.')
  if (args.e2e !== undefined && (typeof args.e2e !== 'string' || !args.e2e.trim())) fail('E2E id must be a non-empty string.')
  let bound
  if (e2eIds.length) {
    bound = args.e2e
    if (bound === undefined && e2eIds.length === 1) bound = e2eIds[0]
    if (bound === undefined) fail('Specify an e2e id for this ticket. ' + availableE2E())
    if (!e2eIds.includes(bound)) fail('Unknown e2e id. ' + availableE2E())
  } else if (args.e2e !== undefined) {
    fail('This ticket declares no E2E item. ' + availableE2E())
  }
  const sourcePath = await allowedSourcePath(args.file)
  const sourceInfo = await lstat(sourcePath.source).catch(() => undefined)
  if (!sourceInfo || !sourceInfo.isFile() || sourceInfo.isSymbolicLink()) fail('Evidence source must be an existing regular file and must not be a symbolic link.')
  if (sourceInfo.size < 1024) fail('Evidence must be a regular file of at least 1024 bytes.')
  const name = args.name === undefined ? basename(sourcePath.normalized) : args.name
  if (typeof name !== 'string' || !name || basename(name) !== name || name === '.' || name === '..' || /[\\/]/.test(name)) fail('Evidence name must be a plain file name.')
  const extension = extname(name).toLowerCase()
  const bytes = await readFile(sourcePath.normalized)
  mediaFormat(bytes, extension)
  abort(signal)
  const target = bound ? join(evidenceDirectory, 'e2e', bound) : evidenceDirectory
  await mkdir(target, { recursive: true })
  const destination = join(target, name)
  const markdown = join(target, name.slice(0, -extension.length) + '.md')
  const mediaTemp = join(target, '.' + randomUUID() + '.media.tmp')
  const markdownTemp = join(target, '.' + randomUUID() + '.markdown.tmp')
  try {
    await writeFile(mediaTemp, bytes, { flag: 'wx' })
    await writeFile(markdownTemp, args.description.trim() + String.fromCharCode(10), { flag: 'wx' })
    abort(signal)
    await rename(markdownTemp, markdown)
    await rename(mediaTemp, destination)
  } catch (error) {
    await rm(mediaTemp, { force: true })
    await rm(markdownTemp, { force: true })
    throw error
  }
  return { ok: true, ...(bound ? { e2e: bound } : {}), name, bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') }
}

export default function (pi) {
  pi.registerTool({
    name: 'evidence',
    label: 'evidence',
    description: 'Submit a product screenshot or video with its Markdown description. The archive location is managed automatically.',
    parameters: { type: 'object', additionalProperties: false, required: ['file', 'description'], properties: {
      file: { type: 'string' }, description: { type: 'string' }, e2e: { type: 'string' }, name: { type: 'string' },
    } },
    async execute(_id, args, signal) {
      const result = await submit(args, signal)
      return { content: [{ type: 'text', text: JSON.stringify(result) }], details: {} }
    },
  })
}
`
  writeFileSync(path, source, { mode: 0o600 })
}
