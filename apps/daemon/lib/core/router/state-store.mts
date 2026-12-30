import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync } from 'node:fs'
import { access, mkdir, readdir, rm, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { resolveWrenyardEvidenceDir, resolveWrenyardRouterDir, resolveWrenyardStateRoot, resolveWrenyardTodosDir } from '@wrenyard/paths'
import { loadWorktreeRootConfig } from '../../config/reader.mts'
import { managedWorktreeRootsAsync, type ManagedWorktreeRoot } from '../../config/worktree-roots.mts'
import { WORKTREE_METADATA_DIR } from '../storage/legacy-state.mts'
import type { TicketLiveStage } from '@wrenyard/protocol/workspace'
import { publishTicketBoardChanged } from '../../events/event-bus.mts'
import { sameExecution } from './progression.mts'
import { KEY_PATTERN, persist, persistAsync, readJson, readJsonIfPresent, underLockAsync } from '../ticket/persistence.mts'
import { FileMutationQueue } from '../workspace/file-io.mts'
import { TicketError } from '../ticket/types.mts'
import { ownerAlive, processIdentity, type ProcessIdentity } from '../../daemon/execution/index.mts'
import type { CiProgress, DeliveryIntent, RouterHeartbeat, RuntimeTodoRecord, SlotLease } from './types.mts'

export function todoFileName(id: string): string {
  if (!/^[0-9a-f]{8}$/.test(id)) throw new TicketError('invalid_todo_id', 'Expected an eight-digit lowercase hexadecimal todo id.')
  return `${id}.json`
}

/** The name ending of the files of one Worker run: nothing for the first run of an attempt, `-r<n>` for a resumed one. */
function workerSuffix(attempt?: number, resume?: number): string {
  return (attempt === undefined ? '' : `-${attempt}`) + (resume ? `-r${resume}` : '')
}

/** The result file of one Worker run: the first run of an attempt, or a resumed one. */
export function workerFiles(ticketKey: string, todoId: string, attempt?: number, resume?: number) {
  const dir = join(resolveWrenyardEvidenceDir(), ticketKey, todoId)
  return { result_file: join(dir, `worker-result${workerSuffix(attempt, resume)}.json`) }
}

/**
 * The event copy of a Worker run. ACP runs write their normalized records here (no pi session stores them); for
 * pi runs nothing writes it any more, and the transcript of a session pi stored nothing for reads the copies its
 * earlier runs left, by this same rule.
 */
export function workerEventsCopy(ticketKey: string, todoId: string, attempt?: number, resume?: number): string {
  return join(resolveWrenyardEvidenceDir(), ticketKey, todoId, `worker-events${workerSuffix(attempt, resume)}.jsonl`)
}

function normalizeTodo(todo: RuntimeTodoRecord): RuntimeTodoRecord {
  // Older records lack worker completion data and the delivery fields.
  todo.verified_commit ??= null
  todo.merged_commit ??= null
  todo.error ??= todo.status === 'blocked' ? todo.blocked_reason : null
  todo.worker.finished_at ??= null
  todo.worker.exit_code ??= null
  if (!todo.worker.result_file) Object.assign(todo.worker, workerFiles(todo.ticket_key, todo.id))
  for (const key of Object.keys(todo)) if (key.startsWith('repair_')) delete (todo as unknown as Record<string, unknown>)[key]
  if (todo.paused && !['worker', 'acceptance', 'review', 'delivery'].includes(todo.paused.phase)) delete todo.paused
  if (todo.delivery_intent) {
    Reflect.deleteProperty(todo.delivery_intent, 'push')
    Reflect.deleteProperty(todo.delivery_intent, 'mode')
  }
  return todo
}

function listRecords<T>(dir: string): T[] {
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter(name => /^[0-9a-f]{8}\.json$/.test(name)).sort().map(name => readJson(join(dir, name)) as T)
}

async function recordNames(dir: string): Promise<string[]> {
  try { return (await readdir(dir)).sort() } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw error
  }
}

async function listRecordsAsync<T>(dir: string): Promise<T[]> {
  const records: T[] = []
  for (const name of await recordNames(dir)) {
    if (!/^[0-9a-f]{8}\.json$/.test(name)) continue
    const record = await readJsonIfPresent(join(dir, name)) as T | undefined
    if (record !== undefined) records.push(record)
  }
  return records
}

export function pidIsAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw new TicketError('invalid_pid', 'Expected a positive process id.')
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code === 'ESRCH') return false
    if (code === 'EPERM') return true
    throw error
  }
}

export class GitProcessUnavailable extends TicketError {
  constructor() { super('delivery_deferred', 'Could not verify the Git integration process identity. Delivery will retry after backoff.') }
}

// Serialize the owner check and unlink so simultaneous contenders cannot reap a successor.
async function tryLock(dir: string, name: string) {
  const path = join(dir, name)
  const previous = await readJsonIfPresent(path) as { pid: number; child?: ProcessIdentity } | undefined
  if (previous && (pidIsAlive(previous.pid) || previous.child && await ownerAlive({ daemon: previous.child }))) return null
  return underLockAsync(dir, async () => {
    // The identity probe ran outside the lock. Recheck the record before replacing it.
    if (JSON.stringify(await readJsonIfPresent(path)) !== JSON.stringify(previous)) return null
    const owner = { pid: process.pid, started_at: new Date().toISOString() }
    await persistAsync(dir, { [name]: owner })
    let releasing: Promise<void> | undefined
    return {
      async holdProcess(pid: number) {
        const child = await processIdentity(pid)
        if (!child.started_at) throw new GitProcessUnavailable()
        await persistAsync(dir, { [name]: { ...owner, child } })
      },
      release() { return releasing ??= unlink(path) },
    }
  }, true)
}

const activeWorktreeReservations = new Map<string, symbol>()

function worktreeReservationKey(workspace: string, id: string): string {
  return `${resolve(workspace)}\0${id}`
}

export interface WorktreeReservation {
  readonly token: symbol
  readonly [Symbol.asyncDispose]: () => Promise<void>
}

// The project lock serializes Git. Board writers also need to know which binding is in use.
function reservationName(id: string) { return `worktree-${encodeURIComponent(id)}.lock` }

export async function reserveWorktree(workspace: string, id: string): Promise<WorktreeReservation> {
  const lock = await tryLock(resolveWrenyardRouterDir(workspace), reservationName(id))
  if (!lock) throw new TicketError('worktree_busy', 'Another operation is using this worktree.')
  const token = Symbol(`worktree:${id}`)
  const key = worktreeReservationKey(workspace, id)
  activeWorktreeReservations.set(key, token)
  return {
    token,
    async [Symbol.asyncDispose]() {
      try { await lock.release() }
      finally {
        if (activeWorktreeReservations.get(key) === token) activeWorktreeReservations.delete(key)
      }
    },
  }
}

export function assertWorktreeAvailable(workspace: string, id: string | null | undefined, token?: symbol): void {
  if (!id) return
  const active = activeWorktreeReservations.get(worktreeReservationKey(workspace, id))
  if (active && active !== token) throw new TicketError('cleanup_pending', 'Wait for worktree delivery or cleanup to finish.')
  if (active === token) return
  const path = join(resolveWrenyardRouterDir(workspace), reservationName(id))
  if (!existsSync(path)) return
  try {
    const owner = JSON.parse(readFileSync(path, 'utf8')) as { pid?: number }
    if (owner.pid === process.pid) {
      throw new TicketError('cleanup_pending', 'Wait for worktree delivery or cleanup to finish.')
    }
    if (typeof owner.pid === 'number' && pidIsAlive(owner.pid)) {
      throw new TicketError('cleanup_pending', 'Wait for worktree delivery or cleanup to finish.')
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

// Project commands, automatic rebases and delivery share the same write lock across manager instances.
const worktreeRevisions = new Map<string, number>()

export function worktreeRevision(workspace: string, project: string): number {
  return worktreeRevisions.get(`${workspace}\0${project}`) ?? 0
}

export function invalidateWorktreeReads(workspace: string, project: string): void {
  worktreeRevisions.set(`${workspace}\0${project}`, worktreeRevision(workspace, project) + 1)
}

const recordWrites = new FileMutationQueue()
const runtimeRevisions = new Map<string, number>()

export class RouterStateStore {
  readonly todosDir: string
  readonly routerDir: string
  readonly slotsDir: string
  private readonly manualDeliveriesDir: string

  get runtimeRevision() { return runtimeRevisions.get(this.todosDir) ?? 0 }

  private runtimeChanged() { runtimeRevisions.set(this.todosDir, this.runtimeRevision + 1) }

  private readonly stages = new Map<string, Set<TicketLiveStage>>()
  private readonly stageEnds = new Map<string, number>()

  /** Scope a transient stage to the operation, including early returns and aborts. */
  enterStage(key: string, kind: TicketLiveStage['kind'], label: string, detail?: string, phase?: TicketLiveStage['phase']) {
    const active = this.stages.get(key) ?? new Set<TicketLiveStage>()
    this.stages.set(key, active)
    const stage: TicketLiveStage = { kind, ...(phase && { phase }), label, detail, started_at: new Date().toISOString(), inspect: { kind: 'discussion' } }
    active.add(stage)
    const notify = () => { this.runtimeChanged(); void publishTicketBoardChanged(this.workspace, key) }
    notify()
    return {
      move(kind: TicketLiveStage['kind'], label: string, detail?: string, nextPhase?: TicketLiveStage['phase']) {
        Object.assign(stage, { kind, ...(nextPhase && { phase: nextPhase }), label, detail, started_at: new Date().toISOString() })
        notify()
      },
      [Symbol.dispose]: () => {
        active.delete(stage)
        if (!active.size) this.stages.delete(key)
        this.stageEnds.set(key, Date.now())
        notify()
      },
    }
  }

  currentStage(key: string) {
    const active = this.stages.get(key)
    if (!active) return
    const stages = [...active]
    return stages.findLast(stage => stage.kind !== 'waiting_lock') ?? stages[0]
  }

  /** When the last transient stage of a ticket ended in this process. */
  stageEndedAt(key: string) { return this.stageEnds.get(key) }

  constructor(private readonly workspace: string) {
    this.todosDir = resolveWrenyardTodosDir(workspace)
    this.routerDir = resolveWrenyardRouterDir(workspace)
    this.slotsDir = join(this.routerDir, 'slots')
    this.manualDeliveriesDir = join(this.routerDir, 'deliveries')
  }

  // Dispatch allocates and saves the record while holding the router lock.
  async newTodoId(roots?: readonly ManagedWorktreeRoot[]): Promise<string> {
    // The id is also the worktree directory name under the default root and every configured custom one.
    const stateRoot = resolveWrenyardStateRoot()
    const worktreeRoots = roots ?? await managedWorktreeRootsAsync(stateRoot, loadWorktreeRootConfig())
    const metadata = join(stateRoot, 'worktrees', WORKTREE_METADATA_DIR)
    for (;;) {
      const id = randomBytes(4).toString('hex')
      const file = todoFileName(id)
      const names = [join(this.todosDir, file), join(this.slotsDir, file), join(metadata, file),
        ...worktreeRoots.flatMap(root => [join(root.real, id), join(root.path, id)])]
      if (!(await Promise.all(names.map(path => access(path).then(() => true, () => false)))).some(Boolean)) return id
    }
  }

  readTodo(id: string): RuntimeTodoRecord {
    return normalizeTodo(readJson(join(this.todosDir, todoFileName(id))) as RuntimeTodoRecord)
  }

  readTodoIfPresentSync(id: string): RuntimeTodoRecord | undefined {
    if (existsSync(join(this.todosDir, todoFileName(id)))) return this.readTodo(id)
  }

  async readTodoIfPresent(id: string): Promise<RuntimeTodoRecord | undefined> {
    const todo = await readJsonIfPresent(join(this.todosDir, todoFileName(id))) as RuntimeTodoRecord | undefined
    return todo && normalizeTodo(todo)
  }

  async localTodoIds(): Promise<Set<string>> {
    return new Set((await recordNames(this.todosDir)).filter(name => /^[0-9a-f]{8}\.json$/.test(name)).map(name => name.slice(0, -5)))
  }

  async listTodosAsync(): Promise<RuntimeTodoRecord[]> {
    return (await listRecordsAsync<RuntimeTodoRecord>(this.todosDir)).map(normalizeTodo)
  }

  async readCiProgress(key: string, id?: string | null): Promise<CiProgress | undefined> {
    const todo = id ? await readJsonIfPresent(join(this.todosDir, todoFileName(id))) as RuntimeTodoRecord | undefined : undefined
    if (todo) return todo.ci_progress
    if (!KEY_PATTERN.test(key)) throw new TicketError('invalid_argument', 'Invalid ticket key.')
    const manual = await readJsonIfPresent(join(this.manualDeliveriesDir, `${key}.json`)) as DeliveryIntent | undefined
    return manual?.ci_progress
  }

  listTodos(): RuntimeTodoRecord[] { return listRecords<RuntimeTodoRecord>(this.todosDir).map(normalizeTodo) }

  writeTodo(todo: RuntimeTodoRecord): void {
    mkdirSync(this.todosDir, { recursive: true })
    persist(this.todosDir, { [todoFileName(todo.id)]: todo })
    this.runtimeChanged()
  }

  writeTodoAsync(todo: RuntimeTodoRecord): Promise<void> {
    const file = todoFileName(todo.id)
    const snapshot = structuredClone(todo)
    return recordWrites.run(join(this.todosDir, file), async () => {
      const current = await this.readTodoIfPresent(snapshot.id)
      if (current && (current.ticket_key !== snapshot.ticket_key || current.attempt > snapshot.attempt ||
        current.attempt === snapshot.attempt && (current.worktree_id !== snapshot.worktree_id ||
          (current.worker.resume_count ?? 0) > (snapshot.worker.resume_count ?? 0) && !current.worker.launch_pending))) {
        throw new TicketError('candidate_changed', 'A later execution owns this record.')
      }
      await persistAsync(this.todosDir, { [file]: snapshot })
      this.runtimeChanged()
    })
  }

  removeTodo(id: string): Promise<void> {
    const path = join(this.todosDir, todoFileName(id))
    return recordWrites.run(path, async () => {
      await rm(path, { force: true })
      this.runtimeChanged()
    })
  }

  private changeTodo(id: string, change: (todo: RuntimeTodoRecord) => boolean, requireRecord = false): Promise<void> {
    const file = todoFileName(id)
    return recordWrites.run(join(this.todosDir, file), async () => {
      const todo = await this.readTodoIfPresent(id)
      if (!todo && requireRecord) throw new TicketError('candidate_changed', 'The delivery attempt is unavailable.')
      if (todo && change(todo)) {
        await persistAsync(this.todosDir, { [file]: todo })
        this.runtimeChanged()
      }
    })
  }

  listSlots(): SlotLease[] { return listRecords(this.slotsDir) }

  listSlotsAsync(): Promise<SlotLease[]> { return listRecordsAsync(this.slotsDir) }

  /** Leases whose work is running or still finishing; paused leases are excluded. */
  activeSlots(): SlotLease[] { return this.listSlots().filter(slot => !slot.paused) }

  writeSlot(slot: SlotLease): void {
    mkdirSync(this.slotsDir, { recursive: true })
    persist(this.slotsDir, { [todoFileName(slot.todo_id)]: slot })
    this.runtimeChanged()
  }

  async writeSlotAsync(slot: SlotLease): Promise<void> {
    await persistAsync(this.slotsDir, { [todoFileName(slot.todo_id)]: slot })
    this.runtimeChanged()
  }

  async readSlot(id: string): Promise<SlotLease | undefined> {
    return await readJsonIfPresent(join(this.slotsDir, todoFileName(id))) as SlotLease | undefined
  }

  async removeSlot(id: string): Promise<void> {
    await rm(join(this.slotsDir, todoFileName(id)), { force: true })
    this.runtimeChanged()
  }

  async tryRouterLock(): Promise<(() => Promise<void>) | null> { return (await tryLock(this.routerDir, 'router.lock'))?.release ?? null }

  async tryDeliveryLock(project: string) {
    const lock = await tryLock(this.routerDir, `merge-${encodeURIComponent(project)}.lock`)
    if (!lock) return null
    return {
      ...lock,
      release: () => {
        invalidateWorktreeReads(this.workspace, project)
        return lock.release()
      },
    }
  }

  async acquireDeliveryLock(project: string, signal?: AbortSignal) {
    for (;;) {
      signal?.throwIfAborted()
      const lock = await this.tryDeliveryLock(project)
      if (lock) {
        if (!signal?.aborted) return lock
        await lock.release()
        signal.throwIfAborted()
      }
      // Preserve the caller's interruption reason when waking a lock waiter.
      await delay(50, undefined, { signal }).catch(error => { throw signal?.reason ?? error })
    }
  }

  async clearWorktreePath(todoId: string | null | undefined, worktreeId: string): Promise<void> {
    if (!todoId) return
    await this.changeTodo(todoId, todo => {
      if (todo.worktree_id !== worktreeId || todo.worktree_path === null) return false
      todo.worktree_path = null
      return true
    })
  }

  writeWorkerPid(id: string, runId: string, pid: number): Promise<void> {
    return this.changeTodo(id, todo => {
      if (todo.worker.run_id !== runId) return false
      todo.worker.pid = pid
      return true
    })
  }

  writeCiProgress(expected: RuntimeTodoRecord, progress?: CiProgress): Promise<void> {
    return this.changeTodo(expected.id, todo => {
      if (!sameExecution(todo, expected)) return false
      if (progress) todo.ci_progress = progress
      else delete todo.ci_progress
      return true
    })
  }

  /** Applies a change to the record as it is on disk when this write's turn comes. */
  updateTodo(expected: RuntimeTodoRecord | string, mutate: (todo: RuntimeTodoRecord) => void): Promise<RuntimeTodoRecord> {
    const id = typeof expected === 'string' ? expected : expected.id
    const file = todoFileName(id)
    return recordWrites.run(join(this.todosDir, file), async () => {
      const todo = await this.readTodoIfPresent(id)
      if (!todo || typeof expected !== 'string' && !sameExecution(todo, expected)) throw new TicketError('candidate_changed', 'The execution record is no longer available.')
      mutate(todo)
      await persistAsync(this.todosDir, { [file]: todo })
      this.runtimeChanged()
      return todo
    })
  }

  writeDeliveryIntent(expected: RuntimeTodoRecord, intent: RuntimeTodoRecord['delivery_intent']): Promise<void> {
    return this.changeTodo(expected.id, todo => {
      if (!sameExecution(todo, expected) || todo.branch !== expected.branch) {
        throw new TicketError('candidate_changed', 'The delivery attempt changed.')
      }
      if (intent) todo.delivery_intent = intent
      else delete todo.delivery_intent
      return true
    }, intent !== undefined)
  }

  async listManualDeliveries(): Promise<string[]> {
    return (await recordNames(this.manualDeliveriesDir)).filter(name => name.endsWith('.json') && KEY_PATTERN.test(name.slice(0, -5)))
      .map(name => name.slice(0, -5))
  }

  readManualDelivery(key: string): DeliveryIntent | undefined {
    if (!KEY_PATTERN.test(key)) throw new TicketError('invalid_argument', 'Invalid ticket key.')
    const path = join(this.manualDeliveriesDir, `${key}.json`)
    return existsSync(path) ? readJson(path) as DeliveryIntent : undefined
  }

  async readManualDeliveryAsync(key: string): Promise<DeliveryIntent | undefined> {
    if (!KEY_PATTERN.test(key)) throw new TicketError('invalid_argument', 'Invalid ticket key.')
    return await readJsonIfPresent(join(this.manualDeliveriesDir, `${key}.json`)) as DeliveryIntent | undefined
  }

  async writeManualDelivery(key: string, intent?: DeliveryIntent): Promise<void> {
    if (!KEY_PATTERN.test(key)) throw new TicketError('invalid_argument', 'Invalid ticket key.')
    const file = `${key}.json`
    if (intent) {
      await mkdir(this.manualDeliveriesDir, { recursive: true, mode: 0o700 })
      await persistAsync(this.manualDeliveriesDir, { [file]: intent })
      this.runtimeChanged()
    } else {
      await rm(join(this.manualDeliveriesDir, file), { force: true })
      this.runtimeChanged()
    }
  }

  async writeHeartbeat(limit: number, active: number): Promise<void> {
    const state: RouterHeartbeat = { heartbeat: new Date().toISOString(), active, limit }
    await persistAsync(this.routerDir, { 'state.json': state })
  }

  async readHeartbeat(): Promise<RouterHeartbeat | null> {
    return (await readJsonIfPresent(join(this.routerDir, 'state.json')) as RouterHeartbeat | undefined) ?? null
  }
}
