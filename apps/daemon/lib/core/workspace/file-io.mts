import { randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, mkdir, open, opendir, readFile, realpath, rename, unlink } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'

export function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT'
}

export async function* directoryEntries(path: string) {
  let directory
  try { directory = await opendir(path) } catch (error) {
    if (isMissing(error)) return
    throw error
  }
  yield* directory
}

export async function readOptionalText(path: string): Promise<string | null> {
  try { return await readFile(path, 'utf8') } catch (error) {
    if (isMissing(error)) return null
    throw error
  }
}

/** Resolve a missing path through its nearest existing ancestor. */
export async function canonicalizeNearestExisting(path: string): Promise<string> {
  try { return await realpath(path) } catch (error) {
    if (!isMissing(error)) throw error
    const parent = dirname(path)
    if (parent === path) throw error
    return resolve(await canonicalizeNearestExisting(parent), basename(path))
  }
}

/** Reject non-regular files and, where supported, refuse a final symlink at open. */
export async function readRegularText(path: string, options: { singleLink?: boolean } = {}): Promise<string | null> {
  const notRegular = () => Object.assign(new Error('Target is not a regular file'), { code: 'not_a_file' })
  try {
    if (!(await lstat(path)).isFile()) throw notRegular()
    const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
    try {
      const info = await file.stat()
      if (!info.isFile() || (options.singleLink && info.nlink !== 1)) throw notRegular()
      return await file.readFile('utf8')
    } finally {
      await file.close()
    }
  } catch (error) {
    if (isMissing(error)) return null
    if ((error as NodeJS.ErrnoException).code === 'ELOOP') throw notRegular()
    throw error
  }
}

export class FileDurabilityError extends Error {
  readonly code = 'durability_failed'

  constructor(cause: unknown) {
    super('The file was already changed but directory sync failed. Read it again before retrying.', { cause })
  }
}

async function syncDirectories(directory: string, firstCreated?: string): Promise<void> {
  if (process.platform === 'win32') return
  const last = firstCreated === undefined ? directory : dirname(firstCreated)
  for (let path = directory; ; path = dirname(path)) {
    try {
      const handle = await open(path, 'r')
      try { await handle.sync() } finally { await handle.close() }
    } catch (error) {
      throw new FileDurabilityError(error)
    }
    if (path === last) return
  }
}

/** Flush an exclusively created sibling before publishing it by rename. */
export async function replaceFile(path: string, content: string, options: {
  mode?: number
  beforeRename?: () => Promise<void>
} = {}): Promise<void> {
  const directory = dirname(path)
  const firstCreated = await mkdir(directory, { recursive: true })
  const temporary = join(directory, `.${basename(path)}.${randomUUID()}.tmp`)
  const handle = await open(temporary, 'wx', options.mode ?? 0o600)
  try {
    try {
      await handle.writeFile(content, 'utf8')
      await handle.sync()
    } finally {
      await handle.close()
    }
    await options.beforeRename?.()
    await rename(temporary, path)
  } catch (error) {
    await unlink(temporary).catch(() => undefined)
    throw error
  }
  await syncDirectories(directory, firstCreated)
}

export async function removeFile(path: string): Promise<void> {
  await unlink(path)
  await syncDirectories(dirname(path))
}

/** Order mutations by key and release successors even when a mutation fails. */
export class FileMutationQueue {
  private readonly tails = new Map<string, Promise<void>>()

  run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const run = (this.tails.get(key) ?? Promise.resolve()).then(task)
    const tail = run.then(() => undefined, () => undefined)
    this.tails.set(key, tail)
    void tail.then(() => {
      if (this.tails.get(key) === tail) this.tails.delete(key)
    })
    return run
  }
}
