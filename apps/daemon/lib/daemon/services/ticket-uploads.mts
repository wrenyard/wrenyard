import { randomUUID } from 'node:crypto'
import { MAX_TICKET_ATTACHMENT_BYTES, MAX_TICKET_ATTACHMENTS_PER_UPLOAD } from '@wrenyard/protocol/common'
import { prepareTicketUpload, type PreparedTicketUpload } from '../../core/ticket/attachments.mts'
import { TicketError } from '../../core/ticket/types.mts'

const lifetimeMs = 10 * 60 * 1000
const capacity = MAX_TICKET_ATTACHMENT_BYTES * MAX_TICKET_ATTACHMENTS_PER_UPLOAD

/** Stage one attachment per RPC so each request fits the HTTP limit. */
export class PendingUploads<Upload extends { data: Buffer; sha256: string }> {
  private readonly pending = new Map<string, { scope?: string; upload: Upload; expiry: NodeJS.Timeout }>()
  private bytes = 0
  private readonly inUse = new Set<string>()

  constructor(private readonly label: string) {}

  stagePrepared(upload: Upload, scope?: string) {
    if (this.bytes + upload.data.length > capacity || this.pending.size >= 200) {
      throw new TicketError('uploads_busy', `Too many pending ${this.label} uploads. Finish or retry your submission later.`)
    }
    const token = randomUUID()
    const expiry = setTimeout(() => this.remove(token), lifetimeMs).unref()
    this.pending.set(token, { scope, upload, expiry })
    this.bytes += upload.data.length
    return { token, id: upload.sha256 }
  }

  private remove(token: string) {
    const item = this.pending.get(token)
    if (!item) return
    this.pending.delete(token)
    this.bytes -= item.upload.data.length
    clearTimeout(item.expiry)
  }

  get(tokens: readonly string[], scope?: string): Upload[] {
    return [...new Set(tokens)].map(token => {
      const item = this.pending.get(token)
      if (!item || item.scope !== scope) throw new TicketError('upload_expired', `Upload the ${this.label} attachment again before submitting.`)
      return item.upload
    })
  }

  consume(tokens: readonly string[]) {
    for (const token of tokens) this.remove(token)
  }

  async use<T>(tokens: string[] | undefined, action: (uploads: Upload[]) => T | Promise<T>): Promise<T> {
    const ids = tokens ?? []
    if (ids.some(id => this.inUse.has(id))) throw new TicketError('uploads_busy', 'An attachment is already being submitted.')
    const uploads = this.get(ids)
    for (const id of ids) this.inUse.add(id)
    try {
      const result = await action(uploads)
      this.consume(ids)
      return result
    } finally {
      for (const id of ids) this.inUse.delete(id)
    }
  }

  clear() {
    for (const token of this.pending.keys()) this.remove(token)
  }
}

export class TicketUploads extends PendingUploads<PreparedTicketUpload> {
  constructor() { super('ticket') }

  stage(input: { name: string; data: string }, scope?: string) {
    return this.stagePrepared(prepareTicketUpload(input), scope)
  }
}
