import { createHash } from 'node:crypto'
import { readFile, realpath, stat } from 'node:fs/promises'
import { join, resolve, sep } from 'node:path'
import { resolveWrenyardAttachmentsDir } from '@wrenyard/paths'
import { rootProjectOf } from '@wrenyard/protocol/channel'
import { htmlFile, type PreparedTicketUpload } from './attachments.mts'
import { TicketError, type SyncWorkInput, type Ticket } from './types.mts'

function invalid(detail: string): never { throw new TicketError('invalid_sync_plan', detail) }

/** Resolve file inputs before acquiring the board lock. The transaction rechecks attachment ownership. */
export async function prepareSyncFiles(workspace: string, story: Ticket, tasks: SyncWorkInput[]) {
  const uploads = new Map<string, PreparedTicketUpload>()
  for (const path of new Set(tasks.flatMap(task => task.spec_paths ?? []))) {
    const file = resolve(await realpath(workspace), path)
    const allowed = htmlFile.test(path) ? path.startsWith('docs/') && !path.includes('\\') : /^docs\/specs\/[^\\]+\.md$/.test(path)
    if (!allowed || path.split('/').some(part => !part || part === '.' || part === '..') ||
        await realpath(file).catch(() => '') !== file || !(await stat(file).catch(() => undefined))?.isFile()) invalid(`Invalid Spec: ${path}`)
  }
  for (const id of new Set(tasks.flatMap(task => task.attachments ?? []))) {
    const item = story.attachments?.find(file => file.id === id)
    if (!item) invalid(`Unknown Story attachment: ${id}`)
    const root = resolveWrenyardAttachmentsDir(workspace)
    const file = join(root, story.key, item.path.split('/').at(-1)!)
    const path = await realpath(file).catch(() => '')
    if (!path || !path.startsWith(join(await realpath(root), story.key) + sep)) invalid(`Unavailable attachment: ${id}`)
    const data = await readFile(path)
    if (createHash('sha256').update(data).digest('hex') !== id) invalid(`Changed attachment: ${id}`)
    uploads.set(id, { ...item, data })
  }
  return uploads
}

/** Visit references before their dependants, preserving input order for independent tasks. */
export function orderSyncWork(tasks: SyncWorkInput[], story: Ticket, tickets: ReadonlyMap<string, Ticket>) {
  const refs = new Map<string, SyncWorkInput>()
  for (const task of tasks) {
    if (task.status && task.status !== 'todo') invalid('Planned work must enter todo.')
    if (!task.ref) continue
    if (refs.has(task.ref) || tickets.has(task.ref.toUpperCase())) invalid(`Ambiguous ref: ${task.ref}`)
    refs.set(task.ref, task)
  }
  const visiting = new Set<SyncWorkInput>()
  const sorted = new Set<SyncWorkInput>()
  function visit(task: SyncWorkInput) {
    if (sorted.has(task)) return
    if (visiting.has(task)) invalid('Cyclic plan dependency.')
    visiting.add(task)
    for (const key of task.blocked_by ?? []) {
      const local = refs.get(key)
      if (local) visit(local)
      else {
        const existing = tickets.get(key.toUpperCase())
        if (!existing || rootProjectOf(existing.project) !== rootProjectOf(story.project)) invalid(`Invalid dependency: ${key}`)
      }
    }
    visiting.delete(task)
    sorted.add(task)
  }
  tasks.forEach(visit)
  return sorted
}
