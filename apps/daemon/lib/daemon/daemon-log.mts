import { appendFile, lstat, mkdir, readdir, rename, stat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { redactDiagnosticText, redactForLog } from './execution/redaction.mts'

const MAX_LOG_BYTES = 10 * 1024 * 1024
const MAX_ARCHIVES = 5
const ROTATION_RETRY_MS = 1_000
export const DAEMON_LOG_ARCHIVE_RE = /^daemon\.\d{8}-\d{6}-\d{3}\.log$/u
const QUEUE_LIMIT = 128
const FLUSH_TIMEOUT_MS = 1_000
const prefix = '[wrenyard-daemon]'
type LogEntry = { path: string; line: string }
const queue: LogEntry[] = []
let dropped: { path: string; count: number } | undefined
let draining: Promise<void> | undefined
// The queue has a single writer, so it can track successful appends without polling the file.
let active: { path: string; bytes: number; retryAt: number } | undefined

/** Queue one diagnostic for stderr and the daemon's best-effort log file. */
export function writeDaemonLog(level: 'debug' | 'info' | 'warn' | 'error', message: string, meta?: unknown): void {
  const path = join(resolveWrenyardStateRoot(), 'logs', 'daemon.log')
  if (queue.length >= QUEUE_LIMIT) {
    dropped ??= { path, count: 0 }
    dropped.count++
    return
  }
  const safeMessage = redactDiagnosticText(message)
  const suffix = meta === undefined ? '' : ` ${formatLogMeta(meta)}`
  queue.push({ path, line: `${prefix} ${level}: ${safeMessage}${suffix}\n` })
  draining ??= new Promise<void>(resolve => setImmediate(resolve)).then(drain)
}

function formatLogMeta(meta: unknown): string {
  if (meta instanceof Error) return redactDiagnosticText(meta.stack ?? meta.message)
  if (typeof meta === 'string') return redactDiagnosticText(JSON.stringify(meta))
  try {
    const value = meta !== null && typeof meta === 'object' ? redactForLog(meta) : meta
    return redactDiagnosticText(JSON.stringify(value) ?? String(value))
  } catch {
    return redactDiagnosticText(String(meta))
  }
}

async function rotateLog(path: string): Promise<void> {
  const directory = dirname(path)
  if (!(await lstat(directory)).isDirectory()) throw new Error('Unsafe log directory')
  const entries = await readdir(directory, { withFileTypes: true })
  const archives = entries.filter(entry => entry.isFile() && DAEMON_LOG_ARCHIVE_RE.test(entry.name))
    .map(entry => entry.name).sort()
  let time = Date.now()
  let name: string
  do {
    const stamp = new Date(time++).toISOString().replace(/[-:Z]/gu, '').replace(/[T.]/gu, '-')
    name = `daemon.${stamp}.log`
  } while (entries.some(entry => entry.name === name))
  await rename(path, join(directory, name))
  // A locked archive can wait until the next rotation. The rename already succeeded.
  for (const oldest of archives.slice(0, 1 - MAX_ARCHIVES)) {
    await unlink(join(directory, oldest)).catch(() => {})
  }
}

async function appendLog(path: string, line: string): Promise<void> {
  if (active?.path !== path) {
    await mkdir(dirname(path), { recursive: true })
    const bytes = (await stat(path).catch(() => undefined))?.size ?? 0
    active = { path, bytes, retryAt: 0 }
  }
  const bytes = Buffer.byteLength(line)
  if (active.bytes > 0 && active.bytes + bytes > MAX_LOG_BYTES && Date.now() >= active.retryAt) {
    try {
      await rotateLog(path)
      active.bytes = 0
    } catch {
      // Windows readers can temporarily block rename (EPERM/EBUSY). Keep appending meanwhile.
      active.retryAt = Date.now() + ROTATION_RETRY_MS
    }
  }
  await appendFile(path, line, 'utf8')
  active.bytes += bytes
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
      appendLog(path, line).catch(() => { active = undefined }),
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
