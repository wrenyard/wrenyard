/**
 * Simulated external platform connector for tests and isolated E2E runs.
 *
 * Not registered in production bundles. Supports both direct in-process test
 * control (`emitMessage`, `disconnect`, `reconnect`) and an optional file-based
 * bridge inside the isolated state directory (`status.json`, `inbox.jsonl`,
 * `outbox.jsonl`) so isolated `pnpm dev` E2E verification can drive realistic
 * single-chat, group-chat and disconnect/reconnect flows without adding test
 * RPC methods.
 */

import { randomUUID } from 'node:crypto'
import { appendFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type {
  ConnectorEntryConfig,
  ExternalConnector,
  ExternalConnectorHandlers,
  ExternalConnectorStatusSnapshot,
  ExternalIncomingMessage,
  ExternalOutgoingMessage,
} from './types.mts'

const FILE_POLL_MS = 250

export interface MockConnector extends ExternalConnector {
  readonly id: string
  readonly sent: ExternalOutgoingMessage[]
  emitMessage(message: ExternalIncomingMessage): Promise<void>
  disconnect(reason: string): void
  reconnect(): void
  setStatus(status: ExternalConnectorStatusSnapshot['status'], reason?: string): void
}

export function createMockConnector(
  entry: ConnectorEntryConfig,
  options?: { controlDir?: string },
): MockConnector {
  let handlers: ExternalConnectorHandlers | undefined
  let current: ExternalConnectorStatusSnapshot = { status: 'disconnected', reason: '尚未启动' }
  let started = false
  let pollTimer: ReturnType<typeof setInterval> | undefined
  let inboxLinesProcessed = 0
  let polling = false
  const sent: ExternalOutgoingMessage[] = []
  const controlDir = options?.controlDir

  function updateStatus(next: ExternalConnectorStatusSnapshot): void {
    const unchanged = current.status === next.status && current.reason === next.reason
    current = next
    if (!unchanged && started) handlers?.onStatusChange(current)
  }

  async function syncControlFiles(): Promise<void> {
    if (!controlDir || !started || polling) return
    polling = true
    try {
      const statusRaw = await readFile(join(controlDir, 'status.json'), 'utf8').catch(() => undefined)
      if (statusRaw !== undefined) {
        try {
          const parsed = JSON.parse(statusRaw) as Partial<ExternalConnectorStatusSnapshot>
          if (parsed.status === 'connected' || parsed.status === 'connecting' || parsed.status === 'disconnected' || parsed.status === 'error') {
            const reason = typeof parsed.reason === 'string' && parsed.reason.trim() ? parsed.reason.trim() : undefined
            updateStatus({ status: parsed.status, ...(reason ? { reason } : {}) })
          }
        } catch {
          // Ignore partially written control file; next poll retries.
        }
      }
      const inboxRaw = await readFile(join(controlDir, 'inbox.jsonl'), 'utf8').catch(() => undefined)
      if (inboxRaw !== undefined) {
        const lines = inboxRaw.split('\n').filter(line => line.trim() !== '')
        while (inboxLinesProcessed < lines.length && started) {
          const line = lines[inboxLinesProcessed++]!
          let message: ExternalIncomingMessage | undefined
          try { message = JSON.parse(line) as ExternalIncomingMessage } catch { continue }
          if (message && typeof message.messageId === 'string' && typeof message.chatId === 'string' &&
              (message.chatType === 'dm' || message.chatType === 'group') &&
              typeof message.senderId === 'string' && typeof message.text === 'string') {
            await handlers?.onMessage(message)
          }
        }
      }
    } finally {
      polling = false
    }
  }

  return {
    id: entry.id,
    sent,

    async start(nextHandlers: ExternalConnectorHandlers): Promise<void> {
      handlers = nextHandlers
      started = true
      current = { status: 'connected' }
      if (controlDir) {
        await mkdir(controlDir, { recursive: true })
        await syncControlFiles()
        pollTimer = setInterval(() => { void syncControlFiles() }, FILE_POLL_MS)
        pollTimer.unref()
      }
      handlers.onStatusChange(current)
    },

    async stop(): Promise<void> {
      started = false
      if (pollTimer !== undefined) {
        clearInterval(pollTimer)
        pollTimer = undefined
      }
      current = { status: 'disconnected', reason: '连接已停止' }
      handlers = undefined
    },

    status(): ExternalConnectorStatusSnapshot {
      return current
    },

    sendProactive(chatId, text) {
      return this.send({ deliveryId: randomUUID(), chatType: 'dm', chatId, text })
    },

    async send(message: ExternalOutgoingMessage): Promise<void> {
      if (!started || current.status !== 'connected') {
        throw new Error(current.reason ?? 'Simulated platform is disconnected')
      }
      sent.push(message)
      if (controlDir) {
        await mkdir(controlDir, { recursive: true })
        await appendFile(join(controlDir, 'outbox.jsonl'), `${JSON.stringify(message)}\n`, 'utf8')
      }
    },

    async emitMessage(message: ExternalIncomingMessage): Promise<void> {
      if (!started || !handlers) throw new Error(`Mock connector "${entry.id}" is not started`)
      await handlers.onMessage(message)
    },

    disconnect(reason: string): void {
      updateStatus({ status: 'disconnected', reason })
    },

    reconnect(): void {
      updateStatus({ status: 'connected' })
    },

    setStatus(status: ExternalConnectorStatusSnapshot['status'], reason?: string): void {
      updateStatus({ status, ...(reason ? { reason } : {}) })
    },
  }
}
