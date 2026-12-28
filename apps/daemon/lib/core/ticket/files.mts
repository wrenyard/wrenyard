import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { open, readFile, stat } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'
import { basename, extname, resolve } from 'node:path'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { evidencePath, ticketAttachmentPath } from '@wrenyard/paths/evidence'
import type { TicketAttachment } from '@wrenyard/protocol/common'
import type { AcceptanceArtifactMeta, TicketFileRead } from '@wrenyard/protocol/workspace'
import { resolveWorkspaceSpecPath } from '../workspace/doc-paths.mts'
import { describeEvidence } from '../router/evidence-derivatives.mts'
import { assertRealInside } from '../../daemon/services/bot-agents/config.mts'
import { evidenceFileId } from './ac.mts'
import { htmlFile, ticketAttachmentRetentionDays } from './attachments.mts'
import { TicketError, type TicketFile, type TicketView } from './types.mts'

const dayMs = 86_400_000
const sevenDaysMs = 7 * dayMs
const textReadLimit = 256 * 1024
const htmlReadLimit = 2 * 1024 * 1024

export function specFileId(path: string): string {
  return `spec:${createHash('sha256').update(path).digest('hex').slice(0, 8)}`
}

function specMime(path: string): string {
  if (htmlFile.test(path)) return 'text/html'
  const extension = extname(path).toLowerCase()
  if (extension === '.md' || extension === '.markdown') return 'text/markdown'
  if (extension === '.pdf') return 'application/pdf'
  if (extension === '.txt') return 'text/plain'
  return 'application/octet-stream'
}

function evidenceMime(uri: string, kind: 'screenshot' | 'video'): string {
  const extension = extname(uri).toLowerCase()
  if (kind === 'video') return extension === '.mp4' ? 'video/mp4' : extension === '.mov' ? 'video/quicktime' : 'video/webm'
  return extension === '.png' ? 'image/png' : extension === '.webp' ? 'image/webp' : 'image/jpeg'
}

async function fileTime(path: string): Promise<{ bytes: number; added_at: string; expired?: boolean } | undefined> {
  try {
    const info = await stat(path)
    if (!info.isFile()) return
    return { bytes: info.size, added_at: info.mtime.toISOString(), ...(Date.now() - info.mtimeMs > sevenDaysMs && { expired: true }) }
  } catch { return }
}

/** Story criteria reference the execution ticket that owns the captured bytes. */
export function ticketEvidenceSources(ticket: TicketView, artifacts = ticket.meta?.acceptance_evidence ?? []) {
  const sources = new Map<string, { key: string; artifact: AcceptanceArtifactMeta; ac_id?: string }>()
  for (const artifact of artifacts) {
    const id = evidenceFileId(artifact.uri)
    const ac = ticket.ac?.find(item => item.evidence.includes(id))
    sources.set(artifact.uri, { key: ticket.key, artifact, ...(ac && { ac_id: ac.id }) })
  }
  for (const ac of ticket.story_fields?.acceptance_criteria ?? []) {
    for (const artifact of ac.evidence ?? []) {
      sources.set(artifact.uri, { key: artifact.ticket_key, artifact, ac_id: ac.id })
    }
  }
  return [...sources.values()]
}

/** A read-only projection. The three sources retain their existing storage locations; a spec keeps its recorded URI and is read from where the document lives now. */
export async function ticketFiles(workspace: string, ticket: TicketView, artifacts?: AcceptanceArtifactMeta[]): Promise<TicketFile[]> {
  const specs = await Promise.all(ticket.spec_paths.map(async path => {
    const file = resolve(workspace, (await resolveWorkspaceSpecPath(workspace, path)).path)
    let info: Awaited<ReturnType<typeof fileTime>>
    try { await assertRealInside(workspace, file); info = await fileTime(file) } catch { info = undefined }
    return { id: specFileId(path), kind: 'spec' as const, name: basename(path), uri: `workspace://${path}`,
      mime: specMime(path), bytes: info?.bytes, added_by: 'workspace', added_at: info?.added_at ?? ticket.created_at }
  }))
  const uploads = (ticket.attachments ?? []).map(item => ({
    id: item.id, kind: 'upload' as const, name: item.name, uri: `ticket://attachments/${ticket.key}/${basename(item.path)}`,
    mime: item.mime, bytes: item.bytes, sha256: item.sha256, ...(item.width !== undefined && { width: item.width }),
    ...(item.height !== undefined && { height: item.height }), added_by: item.added_by, added_at: item.added_at,
    ...(uploadExpired(workspace, ticket, item) && { expired: true }),
  }))
  const evidence = await Promise.all(ticketEvidenceSources(ticket, artifacts).map(async ({ key, artifact, ac_id }) => {
    const id = evidenceFileId(artifact.uri)
    const described = await describeEvidence(key, artifact)
    let path: string | null = null
    try { path = await evidencePath(resolveWrenyardStateRoot(), key, artifact.uri) } catch { path = null }
    const info = path ? await fileTime(path) : undefined
    return { id, kind: 'evidence' as const, name: basename(artifact.uri), uri: artifact.uri,
      mime: evidenceMime(artifact.uri, artifact.kind), bytes: artifact.bytes, sha256: artifact.sha256,
      ...(described.width !== undefined && { width: described.width }), ...(described.height !== undefined && { height: described.height }),
      ...(described.durationMs != null && { duration_ms: described.durationMs }),
      ...(described.description && { description: described.description }),
      ...(ac_id && { ac_id }), added_by: 'worker', added_at: info?.added_at ?? ticket.updated_at,
      ...(info?.expired && { expired: true }) }
  }))
  const order = { spec: 0, upload: 1, evidence: 2 }
  return [...specs, ...uploads, ...evidence].sort((a, b) => order[a.kind] - order[b.kind] || b.added_at.localeCompare(a.added_at))
}

/** A missing upload counts as expired once its recorded age passed the retention of its ticket type, like evidence; a recently added missing file is merely unavailable. */
function uploadExpired(workspace: string, ticket: TicketView, item: TicketAttachment): boolean {
  return !ticketAttachmentPath(workspace, ticket.key, item.path) && Date.now() - Date.parse(item.added_at) > ticketAttachmentRetentionDays(ticket.type) * dayMs
}

export type { TicketFileRead } from '@wrenyard/protocol/workspace'

export async function readTicketFile(workspace: string, ticket: TicketView, id: string): Promise<TicketFileRead> {
  const file = (await ticketFiles(workspace, ticket)).find(file => file.id === id)
  if (!file) throw new TicketError('file_not_found', 'Select a file listed on this ticket.')
  const base = { id: file.id, kind: file.kind, name: file.name, mime: file.mime }
  let path: string | null = null
  let owner = ticket.key
  if (file.kind === 'spec') {
    if (!file.mime.startsWith('text/')) throw new TicketError('file_unavailable', 'This specification file is not text and cannot be read as text.')
    path = resolve(workspace, (await resolveWorkspaceSpecPath(workspace, file.uri.slice('workspace://'.length))).path)
    await assertRealInside(workspace, path).catch(() => { path = null })
  } else if (file.kind === 'upload') {
    if (file.expired) throw new TicketError('file_expired', 'This attachment has expired.')
    const attachment = ticket.attachments?.find(item => item.id === id)
    path = attachment ? ticketAttachmentPath(workspace, ticket.key, attachment.path) : null
  } else {
    owner = ticketEvidenceSources(ticket).find(source => source.artifact.uri === file.uri)?.key ?? ticket.key
    try { path = await evidencePath(resolveWrenyardStateRoot(), owner, file.uri) } catch { path = null }
    if (!path) throw new TicketError('file_unavailable', 'This evidence file no longer exists.')
    if (file.expired) throw new TicketError('file_expired', 'This evidence file has expired.')
  }
  if (!path) throw new TicketError('file_unavailable', 'This file is not available.')
  if (!file.mime.startsWith('text/')) {
    if (!file.sha256) throw new TicketError('file_unavailable', 'This media file is not available.')
    return { ...base, url: `/api/evidence/${owner}/${file.sha256}` }
  }
  try {
    const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const info = await handle.stat()
      if (!info.isFile()) throw new TicketError('file_unavailable', 'This file is not available.')
      const limit = file.mime === 'text/html' ? htmlReadLimit : textReadLimit
      const bytes = Buffer.alloc(Math.min(info.size, limit) + 1)
      let length = 0
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length)
        if (!bytesRead) break
        length += bytesRead
      }
      const truncated = length > limit
      const body = bytes.subarray(0, Math.min(length, limit))
      const decoder = new StringDecoder('utf8')
      return { ...base, text: truncated ? decoder.write(body) : decoder.end(body), ...(truncated && { truncated: true }) }
    } finally { await handle.close() }
  } catch (error) {
    if (error instanceof TicketError) throw error
    throw new TicketError('file_unavailable', 'This file is not available.')
  }
}

export type FactTicketFile = TicketFile & { text?: string | null }

/** Only plain text and Markdown uploads are inlined. Prototypes stay available on demand. */
export async function factTicketFiles(workspace: string, ticket: TicketView): Promise<FactTicketFile[]> {
  const files = await ticketFiles(workspace, ticket)
  return Promise.all(files.map(async file => {
    if (file.kind !== 'upload' || file.mime === 'text/html' || !file.mime.startsWith('text/')) return file
    const attachment = ticket.attachments?.find(item => item.id === file.id)
    const path = attachment && ticketAttachmentPath(workspace, ticket.key, attachment.path)
    if (!path) return { ...file, text: null }
    try { return { ...file, text: await readFile(path, 'utf8') } } catch { return { ...file, text: null } }
  }))
}
