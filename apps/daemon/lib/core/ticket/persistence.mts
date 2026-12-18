import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, open, readdir, readFile, realpath, rename, rm, rmdir, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveWrenyardStateRoot, workspaceHash } from '@wrenyard/paths'
import { boardLockOwner, stallContext, type BoardLockOwner, type BoardOperation } from '../diagnostics/stall-context.mts'
import { TicketError } from './types.mts'

export const KEY_PATTERN = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]*$/
/** The pending channel event queue in a transaction's write set. It is local runtime state and lives below the state root. */
export const CHANNEL_EVENTS_FILE = '_channel-events.json'
// A journal from before the board metadata was derived may still list it; replay drops it.
const RETIRED_FILES = new Set(['_board.json'])
const JOURNAL = '.transaction.json'
const activeLocks = new Map<string, BoardLockOwner>()
const acquiringLocks = new Set<string>()
const localWaiters = new Map<string, (() => void)[]>()
const sleep = new Int32Array(new SharedArrayBuffer(4))

async function waitLocalLock(canonicalDir: string, deadline?: number): Promise<void> {
  const controller = new AbortController()
  let queue = localWaiters.get(canonicalDir)
  if (!queue) {
    queue = []
    localWaiters.set(canonicalDir, queue)
  }
  const wake = () => controller.abort()
  queue.push(wake)
  // Unlock wakes the next waiter directly. Only the original lock deadline can expire its place in line.
  try {
    // A runtime wait has no deadline of its own: only an unlock ends it.
    if (deadline === undefined) await new Promise<void>(resolve => controller.signal.addEventListener('abort', () => resolve(), { once: true }))
    else await delay(deadline - Date.now(), undefined, { signal: controller.signal })
  } catch (error) {
    if (!controller.signal.aborted) throw error
  } finally {
    const index = queue.indexOf(wake)
    if (index >= 0) {
      queue.splice(index, 1)
      if (!queue.length) localWaiters.delete(canonicalDir)
    }
  }
}

function wakeLocalLock(canonicalDir: string): void {
  const list = localWaiters.get(canonicalDir)
  const next = list?.shift()
  if (list?.length === 0) localWaiters.delete(canonicalDir)
  next?.()
}

/** One workspace's pending channel events: `<state>/channel-events/<wsHash>.json`. The workspace tickets directory holds tickets only. */
export function channelEventsPath(ticketsDir: string): string {
  return join(resolveWrenyardStateRoot(), 'channel-events', `${workspaceHash(dirname(ticketsDir))}.json`)
}

export function readJson(path: string): unknown {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    throw new TicketError('invalid_file', `Cannot read ${path}: ${error}`)
  }
}

function atomicWrite(dir: string, path: string, data: unknown): void {
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  try {
    writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx' })
    retryTransientFs(() => renameSync(tmp, path))
  } finally {
    if (existsSync(tmp)) unlinkSync(tmp)
  }
}

/** Tickets stay in the board directory; the channel event queue is installed below the state root. */
function write(dir: string, name: string, data: unknown): void {
  const target = name === CHANNEL_EVENTS_FILE ? channelEventsPath(dir) : join(dir, name)
  mkdirSync(dirname(target), { recursive: true })
  atomicWrite(dirname(target), target, data)
}

// A writer can exit between two renames. Retain the complete write set until
// all destinations are installed, and replay it before the next read or write.
function install(dir: string, files: Record<string, unknown>): void {
  for (const [name, data] of journalEntries(files)) write(dir, name, data)
  unlinkSync(join(dir, JOURNAL))
}

export function persist(dir: string, files: Record<string, unknown>): void {
  const names = Object.keys(files)
  if (names.length === 1) write(dir, names[0], files[names[0]])
  if (names.length > 1) {
    atomicWrite(dir, join(dir, JOURNAL), files)
    install(dir, files)
  }
}

/** Persist a single runtime state file by replacing it atomically. */
export async function persistFile(path: string, data: unknown): Promise<void> {
  const dir = dirname(path)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const tmp = join(dir, `.${basename(path)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  const file = await open(tmp, 'wx', 0o600)
  let installed = false
  try {
    try {
      await file.writeFile(`${JSON.stringify(data, null, 2)}\n`)
      await file.sync()
    } finally { await file.close() }
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, path)
        installed = true
        break
      } catch (error) {
        if (!isTransientFsError(error) || attempt >= 50) throw error
        await delay(50)
      }
    }
    // Windows does not support opening a directory for fsync through Node.
    if (process.platform !== 'win32') {
      const directory = await open(dir, 'r')
      try { await directory.sync() } finally { await directory.close() }
    }
  } finally {
    if (!installed) await rm(tmp, { force: true })
  }
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && 'code' in error && error.code === code
}

function isTransientFsError(error: unknown): boolean {
  return hasCode(error, 'EPERM') || hasCode(error, 'EBUSY') || hasCode(error, 'EACCES')
}

function retryTransientFs(action: () => void): void {
  // A Windows scanner can hold a file or directory handle briefly.
  for (let attempt = 0; ; attempt++) {
    try {
      action()
      return
    } catch (error) {
      if (!isTransientFsError(error) || attempt >= 50) throw error
      Atomics.wait(sleep, 0, 0, 50)
    }
  }
}

function removeLockOwner(lock: string, owner: string): void {
  try {
    retryTransientFs(() => unlinkSync(join(lock, owner)))
    // Another process can publish its lock as soon as this directory is empty.
    retryTransientFs(() => rmdirSync(lock))
  } catch (error) {
    if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY')) throw error
  }
}

function recoverDeadOwner(lock: string, observe?: (owner: BoardLockOwner) => void): void {
  try {
    const entries = readdirSync(lock, { withFileTypes: true })
    if (entries.length === 0) {
      // Windows requires an absent destination when publishing the lock directory.
      retryTransientFs(() => rmdirSync(lock))
      return
    }
    const owner = entries.find(entry => /^owner(?:\.\d+)?\.json$/.test(entry.name))
    if (!owner) return
    // Only the contender that removes this owner's unique file may remove the directory.
    if (!lockOwnerAlive(join(lock, owner.name), owner.isFile() ? observe : undefined)) removeLockOwner(lock, owner.name)
  } catch (error) {
    if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY')) throw error
  }
}

function lockOwnerAlive(path: string, observe?: (owner: BoardLockOwner) => void, contents = readFileSync(path, 'utf8')): boolean {
  const { pid, operation } = JSON.parse(contents)
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TicketError('invalid_lock', `Invalid owner PID in ${path}.`)
  if (pid === process.pid) return activeLocks.has(dirname(dirname(path)))
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (hasCode(error, 'ESRCH')) return false
    if (!hasCode(error, 'EPERM')) throw error
  }
  if (observe) observe(boardLockOwner(pid, operation))
  return true
}

export function boardWriter(dir: string): BoardLockOwner | undefined {
  const local = activeLocks.get(dir)
  if (local) return local
  if (acquiringLocks.has(dir)) return { operation: 'unknown' }
  const lock = join(dir, '.lock')
  if (!existsSync(lock)) return
  try {
    const owner = readdirSync(lock).find(name => /^owner(?:\.\d+)?\.json$/.test(name))
    let writer: BoardLockOwner | undefined
    if (owner) lockOwnerAlive(join(lock, owner), value => { writer = value })
    return writer
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
  }
}

export function boardTransactionPending(dir: string): boolean {
  return existsSync(join(dir, JOURNAL))
}

function* boardLock(dir: string, waitForLocal: boolean, operation?: BoardOperation): Generator<number, () => void> {
  mkdirSync(dir, { recursive: true })
  const canonicalDir = realpathSync.native(dir)
  const lock = join(canonicalDir, '.lock')
  const owner = `owner.${process.pid}.json`
  const prepared = mkdtempSync(join(canonicalDir, '.lock-'))
  const deadline = Date.now() + 3000
  const diagnostics = operation ? stallContext : undefined
  const holder: BoardLockOwner = { pid: process.pid, operation: operation ?? 'unknown' }
  let waiter: ReturnType<NonNullable<typeof stallContext>['waitForBoardLock']>
  try {
    // Publish a populated lock atomically. A dead owner is always identifiable.
    writeFileSync(join(prepared, owner), JSON.stringify({ pid: process.pid, operation }), { flag: 'wx' })
    while (true) {
      const localHolder = activeLocks.get(canonicalDir)
      if (localHolder || acquiringLocks.has(canonicalDir)) {
        if (operation) waiter ??= diagnostics?.waitForBoardLock(operation)
        if (localHolder) waiter?.observe(localHolder)
        if (!waitForLocal) throw new TicketError('board_locked', 'Another board operation is in progress. Retry shortly.')
      } else {
        try {
          renameSync(prepared, lock)
          break
        } catch (error) {
          if (!hasCode(error, 'EEXIST') && !hasCode(error, 'ENOTEMPTY') && !isTransientFsError(error)) throw error
          if (operation) waiter ??= diagnostics?.waitForBoardLock(operation)
          if (existsSync(join(lock, owner))) removeLockOwner(lock, owner)
          else recoverDeadOwner(lock, waiter?.observe)
        }
      }
      if (Date.now() >= deadline) throw new TicketError('board_locked', `Ticket board is locked. Check ${lock} and retry.`)
      yield 15
    }
  } catch (error) {
    waiter?.finish()
    rmSync(prepared, { recursive: true, force: true })
    throw error
  }
  const acquiredAt = performance.now()
  const waitMs = waiter?.finish(acquiredAt) ?? 0
  activeLocks.set(canonicalDir, holder)
  const finish = diagnostics?.holdBoardLock(holder, waitMs, acquiredAt)
  const release = () => {
    try {
      try {
        retryTransientFs(() => renameSync(lock, prepared))
      } catch (error) {
        if (!isTransientFsError(error)) throw error
        removeLockOwner(lock, owner)
        return
      }
      retryTransientFs(() => rmSync(prepared, { recursive: true, force: true }))
    } finally {
      activeLocks.delete(canonicalDir)
      wakeLocalLock(canonicalDir)
      finish?.()
    }
  }
  try {
    const journal = join(dir, JOURNAL)
    if (existsSync(journal)) install(dir, journalFiles(journal, readJson(journal)))
    return release
  } catch (error) {
    release()
    throw error
  }
}

export function acquireBoardLock(dir: string, operation?: BoardOperation): () => void {
  const lock = boardLock(dir, false, operation)
  let step = lock.next()
  while (!step.done) {
    Atomics.wait(sleep, 0, 0, step.value)
    step = lock.next()
  }
  return step.value
}

function journalFiles(path: string, files: unknown): Record<string, unknown> {
  if (!files || typeof files !== 'object' || Array.isArray(files)) throw new TicketError('invalid_file', `Invalid transaction in ${path}.`)
  return files as Record<string, unknown>
}

function journalEntries(files: Record<string, unknown>): [string, unknown][] {
  const entries = Object.entries(files).filter(([name]) => !RETIRED_FILES.has(name))
  for (const [name] of entries) {
    if (name !== CHANNEL_EVENTS_FILE && !(name.endsWith('.json') && KEY_PATTERN.test(name.slice(0, -5)))) {
      throw new TicketError('invalid_file', `Invalid transaction destination '${name}'.`)
    }
  }
  return entries
}

export async function readJsonIfPresent(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, 'utf8'))
  } catch (error) {
    if (hasCode(error, 'ENOENT')) return undefined
    throw new TicketError('invalid_file', `Cannot read ${path}: ${error}`)
  }
}

async function retryTransientFsAsync(action: () => Promise<unknown>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await action()
      return
    } catch (error) {
      if (!isTransientFsError(error) || attempt >= 50) throw error
      await delay(50)
    }
  }
}

export async function atomicWriteAsync(path: string, data: string | Buffer, mode?: number): Promise<void> {
  const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`)
  // Only clean up a temporary file we exclusively opened.
  const file = await open(tmp, 'wx', mode)
  try {
    try { await file.writeFile(data) } finally { await file.close() }
    await retryTransientFsAsync(() => rename(tmp, path))
  } catch (error) {
    await retryTransientFsAsync(() => rm(tmp, { force: true }))
    throw error
  }
}

async function writeAsync(dir: string, name: string, data: unknown): Promise<void> {
  const target = name === CHANNEL_EVENTS_FILE ? channelEventsPath(dir) : join(dir, name)
  await mkdir(dirname(target), { recursive: true })
  await atomicWriteAsync(target, `${JSON.stringify(data, null, 2)}\n`)
}

async function installAsync(dir: string, files: Record<string, unknown>): Promise<void> {
  for (const [name, data] of journalEntries(files)) await writeAsync(dir, name, data)
  await retryTransientFsAsync(() => unlink(join(dir, JOURNAL)))
}

export async function persistAsync(dir: string, files: Record<string, unknown>): Promise<void> {
  const names = Object.keys(files)
  if (names.length === 1) await writeAsync(dir, names[0], files[names[0]])
  if (names.length > 1) {
    journalEntries(files)
    await atomicWriteAsync(join(dir, JOURNAL), `${JSON.stringify(files, null, 2)}\n`)
    await installAsync(dir, files)
  }
}

async function removeLockOwnerAsync(lock: string, owner?: string): Promise<void> {
  try {
    if (owner) await retryTransientFsAsync(() => unlink(join(lock, owner)))
    await retryTransientFsAsync(() => rmdir(lock))
  } catch (error) {
    if (!hasCode(error, 'ENOENT') && !hasCode(error, 'ENOTEMPTY')) throw error
  }
}

async function recoverDeadOwnerAsync(lock: string, observe?: (owner: BoardLockOwner) => void): Promise<void> {
  try {
    const entries = await readdir(lock, { withFileTypes: true })
    if (!entries.length) return removeLockOwnerAsync(lock)
    const owner = entries.find(entry => /^owner(?:\.\d+)?\.json$/.test(entry.name))
    if (owner) {
      const path = join(lock, owner.name)
      if (!lockOwnerAlive(path, owner.isFile() ? observe : undefined, await readFile(path, 'utf8'))) await removeLockOwnerAsync(lock, owner.name)
    }
  } catch (error) {
    if (!hasCode(error, 'ENOENT')) throw error
  }
}

type LocalLockWait = boolean | 'until-released'

export async function acquireBoardLockAsync(dir: string, waitForLocal: LocalLockWait = false, operation?: BoardOperation): Promise<(afterUnlock?: () => void) => Promise<void>> {
  await mkdir(dir, { recursive: true })
  const canonicalDir = await realpath(dir)
  const lock = join(canonicalDir, '.lock')
  let deadline: number | undefined = Date.now() + 3000
  const diagnostics = operation ? stallContext : undefined
  const holder = boardLockOwner(process.pid, operation)
  let waiter: ReturnType<NonNullable<typeof stallContext>['waitForBoardLock']>
  while (activeLocks.has(canonicalDir) || acquiringLocks.has(canonicalDir)) {
    if (operation) waiter ??= diagnostics?.waitForBoardLock(operation)
    const localHolder = activeLocks.get(canonicalDir)
    if (localHolder) waiter?.observe(localHolder)
    if (waitForLocal === 'until-released') deadline = undefined
    if (!waitForLocal || (deadline !== undefined && Date.now() >= deadline)) {
      waiter?.finish()
      throw new TicketError('board_locked', 'Another board operation is in progress. Retry shortly.')
    }
    await waitLocalLock(canonicalDir, deadline)
  }
  deadline ??= Date.now() + 3000
  // Reserve locally before yielding. Record a holder only once the owner file is published.
  acquiringLocks.add(canonicalDir)
  const owner = `owner.${process.pid}.json`
  let prepared: string | undefined
  try {
    prepared = await mkdtemp(join(canonicalDir, '.lock-'))
    await writeFile(join(prepared, owner), JSON.stringify({ pid: process.pid, operation }), { flag: 'wx' })
    for (;;) {
      try {
        await rename(prepared, lock)
        break
      } catch (error) {
        if (!hasCode(error, 'EEXIST') && !hasCode(error, 'ENOTEMPTY') && !isTransientFsError(error)) throw error
        if (operation) waiter ??= diagnostics?.waitForBoardLock(operation)
        await recoverDeadOwnerAsync(lock, waiter?.observe)
      }
      if (Date.now() >= deadline) throw new TicketError('board_locked', `Ticket board is locked. Check ${lock} and retry.`)
      await delay(15)
    }
  } catch (error) {
    waiter?.finish()
    try { if (prepared) await rm(prepared, { recursive: true, force: true }) } finally {
      acquiringLocks.delete(canonicalDir)
      wakeLocalLock(canonicalDir)
    }
    throw error
  }
  const acquiredAt = performance.now()
  const waitMs = waiter?.finish(acquiredAt) ?? 0
  acquiringLocks.delete(canonicalDir)
  activeLocks.set(canonicalDir, holder)
  const finish = diagnostics?.holdBoardLock(holder, waitMs, acquiredAt)
  const temp = prepared
  const release = async (afterUnlock?: () => void) => {
    try {
      try {
        await retryTransientFsAsync(() => rename(lock, temp))
      } catch (error) {
        if (!isTransientFsError(error)) throw error
        await removeLockOwnerAsync(lock, owner)
        return
      }
      await retryTransientFsAsync(() => rm(temp, { recursive: true, force: true }))
    } finally {
      activeLocks.delete(canonicalDir)
      try { afterUnlock?.() } finally {
        wakeLocalLock(canonicalDir)
        finish?.()
      }
    }
  }
  try {
    const journal = join(dir, JOURNAL)
    const files = await readJsonIfPresent(journal)
    if (files !== undefined) await installAsync(dir, journalFiles(journal, files))
    return release
  } catch (error) {
    await release()
    throw error
  }
}

export async function underLockAsync<T>(dir: string, action: () => T | Promise<T>, waitForLocal: LocalLockWait = false): Promise<T> {
  const release = await acquireBoardLockAsync(dir, waitForLocal)
  try { return await action() } finally { await release() }
}

export async function underRuntimeLock<T>(dir: string, action: () => Promise<T>): Promise<T> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  // Runtime operations can hold the lock while awaiting an OS process probe or tree termination.
  return underLockAsync(dir, action, 'until-released')
}

export function underLock<T>(dir: string, action: () => T, operation?: BoardOperation): T {
  const release = acquireBoardLock(dir, operation)
  try { return action() } finally { release() }
}
