import { randomUUID } from 'node:crypto'
import { link, lstat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'

export const SELF_UPDATE_EXIT_CODE = 75
export const PREVIOUS_SUITE_VERSION_ENV = 'WRENYARD_PREVIOUS_SUITE_VERSION'
export const REJECTED_SUITE_VERSION_ENV = 'WRENYARD_REJECTED_SUITE_VERSION'

export function isReleaseVersion(value: unknown): value is string {
  return typeof value === 'string' && value === value.trim() && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(value)
}

/** Compare validated plain versions without rounding large patch numbers. */
export function compareVersions(left: string, right: string): number {
  const parts = right.split('.')
  for (const [index, part] of left.split('.').entries()) {
    const other = parts[index]
    if (part.length !== other.length) return part.length - other.length
    if (part !== other) return part < other ? -1 : 1
  }
  return 0
}

export interface ManagedInstall {
  root: string
  versionsDir: string
  version: string
}

export function resolveManagedInstall(suiteRoot: string): ManagedInstall | undefined {
  const versionDir = dirname(suiteRoot)
  const version = basename(versionDir)
  const versionsDir = dirname(versionDir)
  if (basename(suiteRoot) !== 'wrenyard' || basename(versionsDir) !== 'versions' || !isReleaseVersion(version)) return
  return { root: dirname(versionsDir), versionsDir, version }
}

function parseCurrentVersion(text: string): string {
  const value = text.trim()
  if (!isReleaseVersion(value)) throw new Error('Invalid managed installation current version')
  return value
}

export async function readCurrentVersion(root: string): Promise<string> {
  const path = join(root, 'current')
  if (!(await lstat(path)).isFile()) throw new Error('Managed installation current pointer is not a regular file')
  return parseCurrentVersion(await readFile(path, 'utf8'))
}

/** Publish the first pointer without overwriting one created concurrently. */
export async function initializeCurrentVersion(root: string, version: string): Promise<string> {
  try {
    return await readCurrentVersion(root)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const temp = await preparePointer(root, version)
  try {
    await link(temp, join(root, 'current'))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    await rm(temp, { force: true })
  }
  return readCurrentVersion(root)
}

async function preparePointer(root: string, version: string): Promise<string> {
  const temp = join(root, `.current-${randomUUID()}.tmp`)
  try {
    await writeFile(temp, `${version}\n`, { flag: 'wx' })
    return temp
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined)
    throw error
  }
}

/** Prepare a replacement beside the live pointer for atomic publication. */
export async function prepareCurrentVersion(root: string, version: string) {
  const temp = await preparePointer(root, version)
  return {
    publish: () => rename(temp, join(root, 'current')),
    discard: () => rm(temp, { force: true }),
  }
}

export async function writeCurrentVersion(root: string, version: string): Promise<void> {
  const pointer = await prepareCurrentVersion(root, version)
  try {
    await pointer.publish()
  } catch (error) {
    await pointer.discard().catch(() => undefined)
    throw error
  }
}
