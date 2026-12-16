import { randomBytes, randomUUID } from 'node:crypto'
import { link, mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { isNodeId } from '@wrenyard/protocol/mesh'

/** The identity file, `<state root>/node-id`. The red and green slots share the state directory, so they share the identity. */
export function nodeIdentityPath(stateRoot: string): string {
  return join(stateRoot, 'node-id')
}

/**
 * The identity of this device: a random UUID written on first start and read on every later one, so a rename
 * or a slot switch leaves it unchanged. Creation is exclusive: when two first starts race, one writes and both
 * read the winner. A file that holds anything but a lowercase UUID is an error; the identity is never replaced
 * silently.
 */
export async function loadOrCreateNodeId(stateRoot: string): Promise<string> {
  const path = nodeIdentityPath(stateRoot)
  let text: string | undefined
  try { text = await readFile(path, 'utf8') }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  if (text === undefined) {
    await createNodeId(path)
    text = await readFile(path, 'utf8')
  }
  const id = text.trim()
  if (!isNodeId(id)) {
    throw new Error(`The node identity file ${path} does not hold a lowercase UUID and is not replaced. Restore it, or remove it to give this device a new identity.`)
  }
  return id
}

/**
 * Writes a new identity that is readable only by its owner. The file appears complete or not at all: the
 * content is written beside it and linked into place, which fails when another first start got there first.
 */
async function createNodeId(path: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temporary = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(temporary, `${randomUUID()}\n`, { mode: 0o600 })
  try {
    await link(temporary, path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  } finally {
    await unlink(temporary).catch(() => {})
  }
}
