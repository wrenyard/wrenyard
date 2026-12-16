import { randomUUID } from 'node:crypto'
import { access, appendFile, mkdir, open, rename, rm, truncate, writeFile, type FileHandle } from 'node:fs/promises'
import { dirname } from 'node:path'

const writes = new Map<string, Promise<unknown>>()

/** Keep each file's read, repair and write in one transaction, even across service instances. */
export function serializeSessionWrite<T>(path: string, action: () => Promise<T>): Promise<T> {
  const previous = writes.get(path)
  const next = previous ? previous.then(action, action) : Promise.resolve().then(action)
  writes.set(path, next)
  const release = () => { if (writes.get(path) === next) writes.delete(path) }
  void next.then(release, release)
  return next
}

export async function ifSessionFile<T>(action: () => Promise<T>): Promise<T | undefined> {
  try { return await action() } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function sessionFileExists(path: string): Promise<boolean> {
  try { await access(path); return true } catch { return false }
}

export async function replaceSessionFile(path: string, data: Parameters<typeof writeFile>[1], mode?: number): Promise<void> {
  const temp = `${path}.${randomUUID()}.tmp`
  const file = await open(temp, 'wx', mode)
  try {
    try {
      await file.writeFile(data)
      await file.sync()
    } finally { await file.close() }
    await rename(temp, path)
  } finally { await rm(temp, { force: true }) }
}

/** Read a fixed span of a single inode and use file bytes for cursors, including malformed UTF-8. */
export async function* sessionLines(path: string, start = 0) {
  const file = await ifSessionFile(() => open(path, 'r'))
  if (!file) return
  try { yield* sessionFileLines(file, start, (await file.stat()).size) }
  finally { await file.close() }
}

export async function* sessionFileLines(file: FileHandle, start: number, size: number) {
  if (start >= size) return
  let offset = start
  let chunks: Buffer[] = []
  for await (const chunk of file.createReadStream({ start, end: size - 1, autoClose: false }) as AsyncIterable<Buffer>) {
    let low = 0
    for (let newline = chunk.indexOf(10); newline >= 0; newline = chunk.indexOf(10, low)) {
      const piece = chunk.subarray(low, newline)
      const data = chunks.length ? Buffer.concat([...chunks, piece]) : piece
      const end = offset + data.length + 1
      yield { data, offset, end, terminated: true }
      offset = end
      chunks = []
      low = newline + 1
    }
    if (low < chunk.length) chunks.push(chunk.subarray(low))
  }
  if (chunks.length) {
    const data = Buffer.concat(chunks)
    yield { data, offset, end: offset + data.length, terminated: false }
  }
}

/** Only newline-terminated journal records are committed. */
export async function readSessionJournal<T>(path: string) {
  const records: T[] = []
  let partialAt: number | undefined
  for await (const { data, offset, terminated } of sessionLines(path)) {
    if (!terminated) partialAt = offset
    else if (data.length) records.push(JSON.parse(data.toString('utf8')) as T)
  }
  return { records, partialAt }
}

/** Call within the same write transaction that obtained the tail offset. */
export async function appendSessionRecord(path: string, record: unknown, partialAt?: number): Promise<void> {
  const line = `${JSON.stringify(record)}\n`
  await mkdir(dirname(path), { recursive: true, mode: 0o700 })
  if (partialAt !== undefined) await truncate(path, partialAt)
  await appendFile(path, line, { mode: 0o600, flush: true })
}
