import { appendFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'

const QUEUE_LIMIT = 128
const FLUSH_TIMEOUT_MS = 1_000
const prefix = '[wrenyard-daemon]'
type LogEntry = { path: string; line: string }
const queue: LogEntry[] = []
let dropped: { path: string; count: number } | undefined
let draining: Promise<void> | undefined

/** Queue one diagnostic for stderr and the daemon's best-effort log file. */
export function writeDaemonLog(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: unknown): void {
  const path = join(resolveWrenyardStateRoot(), 'logs', 'daemon.log')
  if (queue.length >= QUEUE_LIMIT) {
    dropped ??= { path, count: 0 }
    dropped.count++
    return
  }
  const suffix = meta === undefined ? '' : ` ${formatLogMeta(meta)}`
  queue.push({ path, line: `${prefix} ${level}: ${message}${suffix}\n` })
  draining ??= new Promise<void>(resolve => setImmediate(resolve)).then(drain)
}

function formatLogMeta(meta: unknown): string {
  if (meta instanceof Error) return meta.stack ?? meta.message
  try {
    return JSON.stringify(meta) ?? String(meta)
  } catch {
    return String(meta)
  }
}

async function drain(): Promise<void> {
  while (queue.length) {
    const { path, line } = queue.shift()!
    if (dropped) {
      queue.push({ path: dropped.path, line: `${prefix} warn: daemon log queue saturated {"dropped":${dropped.count}}\n` })
      dropped = undefined
    }
    await Promise.all([
      new Promise<void>(resolve => {
        if (process.stderr.write(line, () => resolve())) resolve()
      }).catch(() => {}),
      mkdir(dirname(path), { recursive: true }).then(() => appendFile(path, line, 'utf8')).catch(() => {}),
    ])
  }
  draining = undefined
}

export async function flushDaemonLog(): Promise<void> {
  if (!draining) return
  let timer: NodeJS.Timeout | undefined
  try {
    await Promise.race([draining, new Promise<void>(resolve => { timer = setTimeout(resolve, FLUSH_TIMEOUT_MS) })])
  } finally {
    clearTimeout(timer)
  }
}
