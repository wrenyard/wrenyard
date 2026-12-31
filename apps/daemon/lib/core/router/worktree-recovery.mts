import { lstat, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { persistAsync, readJsonIfPresent } from '../ticket/persistence.mts'
import { runGit } from '../vcs/git.mts'
import { resolveEnvName } from '../../config/env-name.mts'
import { basename, join } from 'node:path'
import { matchesWorktreePath } from '../../config/worktree-roots.mts'
import { discoverProjectsAsync, verifyProjectsAsync } from '../project/loader.mts'
import { fileIdentityAsync } from '../file-identity.mts'
import { matchesTicketEnv } from '../ticket/visibility.mts'
import { TicketError } from '../ticket/types.mts'
import { setImmediate as yieldToEventLoop } from 'node:timers/promises'
import { resolveWrenyardStateRoot } from '@wrenyard/paths'
import { isPoolParkingBranch, isPoolSlotOccupied, isPoolSlotQuarantined, WORKTREE_ID_RE, type PoolSlot, type ProjectManager } from '../project/manager.mts'
import type { WorktreeLeaseCoordinator } from '../project/lease-coordinator.mts'
import { cleanupWorktree } from '../project/worktree-driver.mts'
import { groupExists } from '../resources/budget-manager.mts'
import { TicketBoard } from '../ticket/store.mts'
import type { TicketSummary } from '../ticket/types.mts'
import { reserveWorktree, type RouterStateStore } from './state-store.mts'
import { directoryEntries, isMissing } from '../workspace/file-io.mts'
import type { RuntimeTodoRecord } from './types.mts'

// Workspace switches replace the Router, but a retained directory is reported once per daemon process.
const reported = new Set<string>()

function optionalEntry(path: string) {
  return lstat(path).catch(error => { if (!isMissing(error)) throw error })
}

function closedWithoutDelivery(ticket: Pick<TicketSummary, 'resolution'>): boolean {
  return ticket.resolution === 'wontfix' || ticket.resolution === 'duplicate'
}

type Retained = { condition: string; retryAt: number; delay: number; firstSeen: number; attempts: number; reason: string }
const hash = (value: string) => createHash('sha256').update(value).digest('hex')

export async function checkoutIdentity(path: string) {
  return Promise.all([path, join(path, '.git')].map(async entry => {
    try {
      const info = await stat(entry, { bigint: true })
      return `${info.dev}:${info.ino}`
    } catch (error) { if (!isMissing(error)) throw error }
  }))
}

export class WorktreeRecovery {
  private sweepDue = true
  private sweepDeferred = false
  private readonly removing = new Set<string>()

  constructor(private readonly projects: ProjectManager, private readonly state: RouterStateStore,
    private readonly active: (key: string, todo?: RuntimeTodoRecord) => boolean,
    private readonly log: (level: 'info' | 'warn', message: string, meta?: unknown) => void,
    private readonly envName = () => resolveEnvName({}),
    private readonly busyWorktree: (id: string) => boolean = () => false,
    private readonly delivering: (project: string) => boolean = () => false,
    private readonly stopped: () => boolean = () => false,
    private readonly leaseCoordinator?: WorktreeLeaseCoordinator) {}

  /** A storage cleanup round asks for one sweep. Repeated requests merge. */
  requestSweep(): void { this.sweepDue = true }

  /** Visit again the worktrees that a sweep left to a delivery. */
  resumeSweep(): void {
    this.sweepDue ||= this.sweepDeferred
    this.sweepDeferred = false
  }

  /** Whether this process is removing the worktree. A removal can outlast the tick that started it. */
  isRemoving(id: string): boolean { return this.removing.has(id) }

  /** Removal of a large worktree holds the project lock for long, so a delivery of the project goes first. */
  private async lockProject(project: string) {
    const lock = this.delivering(project) ? null : await this.state.tryDeliveryLock(project)
    if (!lock) this.sweepDeferred = true
    return lock
  }

  /** The caller runs one sweep at a time and is not draining. */
  async sweep(retire?: (slot: PoolSlot) => void): Promise<void> {
    if (!this.sweepDue) return
    this.sweepDue = false
    if (!await optionalEntry(resolveWrenyardStateRoot())) return
    try { await this.projects.sweepWorkerTemps() } catch (error) { this.log('warn', 'Could not sweep Worker temporary directories', error) }
    const roots = await this.projects.managedWorktreeRootsAsync()
    const ids = new Set<string>()
    for (const root of roots) {
      try {
        if (!(await optionalEntry(root.real))?.isDirectory()) continue
        for await (const entry of directoryEntries(root.real)) {
          if (entry.isDirectory() && WORKTREE_ID_RE.test(entry.name)) ids.add(entry.name)
        }
      } catch (error) {
        this.log('warn', 'Could not scan a managed worktree root', error)
      }
    }
    const projects = []
    for (const project of this.projects.listProjects(await discoverProjectsAsync(this.projects.workspaceRoot))) {
      if (!project.noWorktree && await stat(project.path).then(info => info.isDirectory(), () => false)) projects.push(project)
    }
    const registrations = new Map<string, Map<string, { path: string; branch?: string }>>()
    let inspected = true
    for (const project of projects) {
      try {
        for (const entry of await this.projects.registeredWorktrees(project.path)) {
          const id = basename(entry.path)
          if (!WORKTREE_ID_RE.test(id) || !roots.some(root => matchesWorktreePath(root, id, entry.path))) continue
          const owners = registrations.get(id) ?? new Map()
          owners.set(project.name, entry)
          registrations.set(id, owners)
          if (entry.branch?.startsWith('wrenyard/') && !isPoolParkingBranch(entry.branch)) ids.add(id)
        }
      } catch (error) {
        inspected = false
        this.log('warn', `Could not inspect worktrees for ${project.name}`, error)
      }
    }
    const slots = (await this.projects.listPoolSlotsAsync()).sort((a, b) => (a.created_at ?? '').localeCompare(b.created_at ?? ''))
    const pooledIds = new Set(slots.map(slot => slot.id))
    if (!ids.size && !slots.length) {
      this.log('info', 'Managed worktree sweep finished', { removed: 0, retained: [] })
      return
    }
    const tickets = await TicketBoard.readLatest(this.projects.workspaceRoot, board => board.list())
    const byKey = new Map(tickets.map(ticket => [ticket.key, ticket]))
    const bindings = new Map(tickets.flatMap(ticket => ticket.meta?.worktree_id ? [[ticket.meta.worktree_id, ticket] as const] : []))
    let removed = 0
    const retained: string[] = []
    for (const slot of slots) {
      if (this.stopped()) return
      if (this.busyWorktree(slot.id) || !projects.some(project => project.name === slot.project)) continue
      // Never reclaim or retire quarantined, pipeline-owned, or CLI-owned slots from Ticket recovery.
      if (isPoolSlotQuarantined(slot) || slot.owner?.kind === 'pipeline' || slot.lease?.owner.kind === 'pipeline' || slot.owner?.kind === 'cli') continue
      await yieldToEventLoop()
      try {
        if (retire && !isPoolSlotOccupied(slot) && !bindings.has(slot.id)) {
          if (await this.projects.poolSlotShouldRetire(slot)) retire(slot)
          continue
        }
        const outcome = await this.recoverPoolSlot(slot, bindings.get(slot.id), byKey)
        if (!outcome) continue
        if (outcome.removed) removed++
        if (outcome.retained) retained.push(outcome.retained)
      } catch (error) {
        this.reportOnce(slot.id, 'pool_cleanup_failed', `Could not reclaim managed pool slot ${slot.id}`, error)
      }
    }
    for (const id of ids) {
      if (this.stopped()) return
      if (pooledIds.has(id) || this.busyWorktree(id)) continue
      const metaPath = this.projects.worktreeMetadataPath(id)
      const hasMetaFile = Boolean(await optionalEntry(metaPath))
      if (hasMetaFile) {
        const meta = await this.projects.readWorktreeMetadataAsync(id)
        // Never touch corrupt metadata, quarantined entries, CLI worktrees, or Pipeline worktrees.
        if (!meta || isPoolSlotQuarantined(meta) || meta.owner?.kind === 'cli' || meta.owner?.kind === 'pipeline' || meta.lease?.owner.kind === 'pipeline') {
          continue
        }
      }
      await yieldToEventLoop()
      try {
        const binding = bindings.get(id)
        if (binding && (binding.status !== 'done' || binding.meta?.pending_cleanup || binding.meta?.close_cleanup_requested)) continue
        const owners = registrations.get(id)
        const todo = await this.recordedTodo(owners ? binding?.meta?.todo_id ?? id : id, id)
        const ticket = binding ?? (todo && byKey.get(todo.ticket_key))
        const project = ticket?.project ?? todo?.project
        if (ticket && (ticket.status !== 'done' || ticket.meta?.pending_cleanup || ticket.meta?.close_cleanup_requested)) continue
        const registration = project ? owners?.get(project) : undefined
        const branch = registration?.branch
        let candidatePath = registration?.path
        if (owners) {
          // A Git registration alone cannot prove local ownership.
          if (!branch?.startsWith('wrenyard/') || isPoolParkingBranch(branch)) continue
        } else {
          // Without a complete inventory, absence of a Git registration is unproven.
          if (!inspected) continue
          const directories = []
          for (const root of roots) {
            if ((await optionalEntry(root.real))?.isDirectory() && (await optionalEntry(join(root.real, id)))?.isDirectory()) directories.push(root)
          }
          if (!directories.length) continue
          const recordedPath = todo?.worktree_path
          const matched = recordedPath && directories.find(root => matchesWorktreePath(root, id, recordedPath))
          const path = matched ? join(matched.real, id) : undefined
          const candidates = path ? [path] : directories.map(root => join(root.real, id))
          if ((await Promise.all(candidates.map(dir => optionalEntry(join(dir, '.git'))))).some(Boolean)) {
            this.reportOnce(id, 'unregistered_git_state', `Kept managed worktree directory ${id}: it holds Git state without a worktree registration`)
            continue
          }
          if (!path || !todo || !projects.some(item => item.name === project && item.name === todo.project) ||
              ticket && (ticket.key !== todo.ticket_key || ticket.project !== todo.project)) {
            this.reportOnce(id, 'unproven_ownership', `Kept managed worktree directory ${id}: this workspace cannot prove that a finished ticket left it behind`)
            continue
          }
          candidatePath = path
        }
        const key = ticket?.key ?? todo?.ticket_key
        if (!key || !project || !candidatePath) continue
        const record = todo?.project === project && todo.ticket_key === key ? todo : undefined
        const outcome = await this.reclaim(key, project, id, ticket?.meta?.branch ?? record?.branch ?? branch, record, false,
          { kind: owners ? 'registered' : 'leftover', path: candidatePath })
        if (!outcome) continue
        removed++
        if (outcome.retained) retained.push(outcome.retained)
      } catch (error) {
        this.reportOnce(id, error instanceof Error ? error.message : String(error), `Could not reclaim managed worktree ${id}`, error)
      }
    }
    this.log('info', 'Managed worktree sweep finished', { removed, retained })
  }

  private async recoverPoolSlot(slot: PoolSlot, binding: TicketSummary | undefined,
    tickets: Map<string, TicketSummary>): Promise<{ removed: boolean; retained?: string | null } | undefined> {
    if (isPoolSlotQuarantined(slot)) return
    if (!slot.occupied_by && isPoolSlotOccupied(slot)) return
    const occupant = slot.occupied_by
    const todo = occupant && await this.recordedTodo(occupant.todo_id, slot.id)
    if (occupant && (slot.created_at !== null || todo)) {
      const ticket = tickets.get(occupant.ticket)
      if (!ticket || ticket.status !== 'done' || ticket.meta?.pending_cleanup || ticket.meta?.close_cleanup_requested) return
      const reclaimed = await this.reclaim(ticket.key, slot.project, slot.id, occupant.branch, todo ?? undefined, false)
      return reclaimed && { ...reclaimed, removed: !await this.projects.readPoolSlotAsync(slot.id) }
    }
    if (!occupant && (binding || !await this.projects.poolSlotShouldRetire(slot))) return
    const lock = await this.lockProject(slot.project)
    if (!lock) return
    this.removing.add(slot.id)
    try {
      const current = await this.projects.readPoolSlotAsync(slot.id)
      if (!current || current.project !== slot.project || current.path !== slot.path) return
      const owner = current.occupied_by
      if (owner) {
        if (current.created_at !== null || await this.recordedTodo(owner.todo_id, current.id) ||
            (await this.state.listSlotsAsync()).some(lease => lease.todo_id === owner.todo_id)) return
      } else if (isPoolSlotOccupied(current) || !await this.projects.poolSlotShouldRetire(current)) return
      await using reservation = await reserveWorktree(this.projects.workspaceRoot, slot.id)
      const removable = await TicketBoard.mutateAsync(this.projects.workspaceRoot, board => {
        if (owner) return !this.active(owner.ticket) && !board.findView(owner.ticket)?.sessions?.some(session => session.status === 'running')
        return !board.list().some(ticket => ticket.meta?.worktree_id === slot.id)
      }, undefined, undefined, undefined, true, reservation.token)
      if (!removable) return
      await this.projects.destroyPoolSlot(current)
      return { removed: true }
    } finally {
      this.removing.delete(slot.id)
      await lock.release()
    }
  }

  private async recordedTodo(todoId: string, worktreeId: string): Promise<RuntimeTodoRecord | undefined> {
    if (!/^[0-9a-f]{8}$/u.test(todoId)) return undefined
    const todo = await this.state.readTodoIfPresent(todoId)
    return todo?.id === todoId && todo.worktree_id === worktreeId ? todo : undefined
  }

  private reportOnce(id: string, reason: string, message: string, error?: unknown): void {
    const key = `${resolveWrenyardStateRoot()}:${id}:${reason}`
    if (reported.has(key)) return
    reported.add(key)
    this.log('warn', message, error ?? { reason })
  }

  /** Reserve the binding until the board records the cleanup. */
  private async reclaim(key: string, project: string, id: string, branch: string | undefined, todo: RuntimeTodoRecord | undefined,
    reportClose: boolean, recovery?: { kind: 'registered' | 'leftover'; path: string }, synchronous = false) {
    const lock = await this.lockProject(project)
    if (!lock) return
    this.removing.add(id)
    try {
      if ((await this.state.listSlotsAsync()).some(slot => slot.ticket_key === key || slot.todo_id === todo?.id) ||
          todo?.worker.pid && groupExists(todo.worker.pid)) return
      const pool = reportClose && await this.projects.readPoolSlotAsync(id)
      if (pool && pool.occupied_by && pool.occupied_by.ticket !== key) return
      const workspace = this.projects.workspaceRoot
      await using reservation = await reserveWorktree(workspace, id)
      const prepared = await TicketBoard.mutateAsync(workspace, board => {
        const ticket = board.findView(key)
        const bound = board.list().some(other => other.key !== key && other.meta?.worktree_id === id)
        if (bound || reportClose && !ticket || ticket && ((ticket.status !== 'done' && ticket.status !== 'cancelled') ||
            !board.assignedTo(ticket, this.envName()) || ticket.project !== project || ticket.meta?.pending_cleanup ||
            !!ticket.meta?.close_cleanup_requested !== reportClose ||
            reportClose && !!ticket.meta?.branch && ticket.meta.branch !== branch ||
            ticket.meta?.worktree_id !== id && (reportClose || !todo || ticket.meta?.todo_id !== todo.id))) return
        if (this.active(key, todo) || ticket?.sessions?.some(session => session.status === 'running')) {
          if (synchronous) throw new TicketError('session_running', 'A running session still holds the ticket worktree.')
          return
        }
        return { ticket }
      }, undefined, undefined, undefined, true, reservation.token)
      if (!prepared) return
      const { ticket } = prepared
      const preserve = ticket && (closedWithoutDelivery(ticket) || ticket.meta?.commit === null && ticket.meta.worktree_id === null)
      const mergedBranch = preserve ? undefined : (ticket?.meta?.merged_branch ?? ticket?.delivery_target?.branch ?? this.projects.getProject(project).defaultBranch ?? 'main')
      const head = ticket?.meta?.merged_branch ? ticket.meta.commit ?? undefined : undefined
      const retainChangesAt = reportClose && ticket?.status === 'cancelled' ? join(this.state.routerDir, 'retained', id) : undefined
      const retained = await cleanupWorktree(this.projects, project, id, { branch, head, mergedBranch, recovery, retainChangesAt })
      if (ticket?.meta?.worktree_id === id) {
        await TicketBoard.mutateAsync(workspace, board => {
          const current = board.view(key)
          if (current.project !== project || current.status !== ticket.status || current.meta?.worktree_id !== id ||
              current.meta.branch !== ticket.meta?.branch || current.meta.todo_id !== ticket.meta?.todo_id ||
              current.meta.pending_cleanup || !!current.meta.close_cleanup_requested !== reportClose) {
            throw new TicketError('candidate_changed', 'The ticket changed during worktree cleanup.')
          }
          if (reportClose && retained) board.recordRetainedBranch(key, retained)
          board.releaseCompletedWorktree(key, id)
        }, undefined, undefined, undefined, true, reservation.token)
      }
      await this.state.clearWorktreePath(todo?.id ?? ticket?.meta?.todo_id, id)
      await this.leaseCoordinator?.notifyPoolSlotReleased(project, id)
      return { retained }
    } finally {
      this.removing.delete(id)
      await lock.release()
    }
  }

  async reclaimClosed(ticket: Pick<TicketSummary, 'key' | 'project' | 'meta'>, env: string | undefined, synchronous = false): Promise<void> {
    const { key, project } = ticket
    const meta = ticket.meta
    if (!meta?.close_cleanup_requested || !project || !meta.worktree_id || this.busyWorktree(meta.worktree_id) || !matchesTicketEnv(env, this.envName())) return
    using _activity = this.state.enterStage(key, 'cleanup', '正在清理工作树', project)
    const id = meta.worktree_id
    const binding = JSON.stringify([project, id, meta.branch, env, meta.todo_id])
    const dir = join(this.state.routerDir, 'retained')
    const file = `${hash(key)}.json`
    const previous = await readJsonIfPresent(join(dir, file)) as Retained | undefined
    const inBackoff = (condition: string) => previous?.condition === hash(condition) && previous.retryAt > Date.now()
    let condition = binding
    try {
      const definitions = await verifyProjectsAsync(this.projects.workspaceRoot)
      const checkout = this.projects.findProject(project, definitions)
      const path = checkout?.path
      const directory = path && await stat(path).then(info => info.isDirectory(), () => false)
      condition = JSON.stringify([binding, path, directory && await checkoutIdentity(path!)])
      if (!synchronous && inBackoff(condition)) return
      if (!path || checkout.noWorktree || !directory) {
        throw new TicketError('missing_checkout', `No accessible Git checkout for '${project}' on this host.`)
      }
      await this.projects.assertWorktreeGitRoot(project)
      const roots = await this.projects.managedWorktreeRootsAsync()
      const slot = await this.projects.readPoolSlotAsync(id)
      const registrations = (await this.projects.registeredWorktrees(path))
        .filter(entry => roots.some(root => matchesWorktreePath(root, id, entry.path)))
      const todo = meta.todo_id ? await this.recordedTodo(meta.todo_id, id) : undefined
      const record = todo?.ticket_key === key && todo.project === project ? todo : undefined
      const expectedBranch = meta.branch ?? record?.branch
      const registration = registrations.find(entry => entry.branch?.startsWith('wrenyard/') && !isPoolParkingBranch(entry.branch) && (!expectedBranch || entry.branch === expectedBranch))
      const branch = expectedBranch ?? registration?.branch ?? slot?.occupied_by?.branch
      const recordedPath = this.projects.recordedWorktreePath(project, id)
      const todoPath = record?.worktree_path
      const localTodoPath = todoPath && roots.some(root => matchesWorktreePath(root, id, todoPath)) ? todoPath : undefined
      const status = registration && await runGit(registration.path, ['--no-optional-locks', 'status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z'], { work: 'git' })
      condition = JSON.stringify([condition, registrations, slot, recordedPath, localTodoPath, status?.code, status?.stdout,
        await Promise.all([registration?.path, recordedPath, localTodoPath].map(candidate => candidate && fileIdentityAsync(candidate)))])
      if (!synchronous && inBackoff(condition)) return
      const ownsSlot = slot && slot.project === project && recordedPath &&
        (!isPoolSlotOccupied(slot) || slot.occupied_by?.ticket === key && slot.occupied_by.branch === branch)
      const ownsTree = registrations.length === 1 ? registration : registrations.length === 0 && (recordedPath || localTodoPath)
      if (slot ? !ownsSlot : !ownsTree) {
        throw new TicketError('worktree_mismatch', `No matching local worktree binding for '${project}'.`)
      }
      const recovery = !slot && registration ? { kind: 'registered' as const, path: registration.path } : undefined
      if (await this.reclaim(key, project, id, branch, record, true, recovery, synchronous) && previous) await rm(join(dir, file), { force: true })
    } catch (error) {
      if (error instanceof TicketError && error.code === 'board_locked') return
      if (synchronous) throw error
      const reason = error instanceof Error ? error.message : String(error)
      const same = previous?.condition === hash(condition) && previous.reason === hash(reason)
      if (!same) this.reportOnce(id, `${hash(condition)}:${reason}`, `Could not reclaim closed ticket worktree ${id}`, error)
      const delay = same ? Math.min(previous.delay * 2, 300_000) : 30_000
      await persistAsync(dir, { [file]: { condition: hash(condition), retryAt: Date.now() + delay, delay,
        firstSeen: same ? previous.firstSeen : Date.now(), attempts: same ? previous.attempts + 1 : 1, reason: hash(reason) } satisfies Retained })
    }
  }
}
