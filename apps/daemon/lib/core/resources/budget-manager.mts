import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { MIN_ADMISSION_DISK_GB, TICKET_PRIORITIES, type TicketPriority, type PoolName, type ResourceSnapshot } from '@wrenyard/protocol/workspace'
import { ADMISSION_ZONES, advanceAdmission, GREEN_WINDOW_MS, initialAdmission, memoryRedlineMB, type AdmissionDemand, type AdmissionState, type AdmissionView } from './admission-controller.mts'
import { EventLoopAdmission, type EventLoopWindow } from './event-loop-admission.mts'
import { addWeight, attributeProcesses, emptyLedger, emptyWeight, type GroupOwner, type ResourceLedger, type Weight } from './ledger.mts'
import { initialMachine, SAMPLE_INTERVAL_MS, type MachineResources, type ResourceSampler } from './sampler.mts'

export type { PoolName, ResourceSnapshot } from '@wrenyard/protocol/workspace'
type PoolResources = ResourceSnapshot['pools'][PoolName]

export type LeaseClass = 'worker' | 'reviewer' | 'bot' | 'router'
/** `exit` work finishes a delivery and frees its worktree and memory. `intake` work claims a new ticket or plans one. */
export type LeaseFlow = 'exit' | 'intake'
export interface LeaseOwner { class: LeaseClass; flow?: LeaseFlow; priority?: TicketPriority; ticketKey?: string; todoId?: string; runId?: string }

export interface Lease {
  readonly id: string
  readonly pool: PoolName
  readonly owner: Readonly<LeaseOwner>
  readonly weight: Readonly<Weight>
  readonly grantedAt: number
  readonly queuedMs: number
  readonly active: boolean
  /** Check admission at the first command of a reserved Router CI group. */
  startCi(): boolean
  /** Bind a process group and return a callback to detach it while retaining the reservation. */
  attach(pgid: number): () => void
  release(reason?: string): void
}

interface ActiveLease {
  lease: Lease
  pgid?: number
  bashClass: BashRequestClass
}

export type BashRequestClass = 'quick' | 'regular'

interface Request {
  sequence: number
  owner: LeaseOwner
  bashClass: BashRequestClass
  requestedAt: number
  resolve: (lease: Lease) => void
  reject: (error: unknown) => void
  detachAbort: () => void
}

const CPU_REDLINE = 0.8
const PI_WEIGHT: Weight = { memMB: 200, cores: 0.2 }
const PI_CEILING = 8
const AGE_STEP_MS = 15_000
const units = (pool: PoolName) => pool === 'bash' ? 2 : 1

function rank(request: Request, now: number, computeBrake: boolean): number {
  const { owner, requestedAt } = request
  const priority = TICKET_PRIORITIES.indexOf(owner.priority ?? 'medium') - Math.floor((now - requestedAt) / AGE_STEP_MS)
  // Break ties in favor of finishing deliveries and, under a compute brake, interactive Bots without overriding urgency or aging.
  const preferred = owner.flow === 'exit' || computeBrake && owner.class === 'bot' && owner.flow !== 'intake'
  return preferred ? priority - 0.5 : priority
}
const CONTROLLER_FILE = 'controller.json'
const POOLS: readonly PoolName[] = ['pi-worker', 'reviewer', 'bash']

export function groupExists(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 1) return false
  try { process.kill(process.platform === 'win32' ? pgid : -pgid, 0); return true } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH'
  }
}

function groupOwner({ pool, owner }: Lease): GroupOwner {
  if (pool !== 'bash' && owner.class === 'bot') return 'bot'
  if (pool === 'reviewer') return 'reviewer'
  return pool === 'pi-worker' ? 'piWorker' : owner.class === 'router' ? 'specGate' : 'bash'
}

function abortError() { return new DOMException('Resource request aborted', 'AbortError') }

export class ResourceBudgetManager {
  private readonly leases: Record<PoolName, Map<string, ActiveLease>> = { 'pi-worker': new Map(), reviewer: new Map(), bash: new Map() }
  private readonly queues: Record<PoolName, Request[]> = { 'pi-worker': [], reviewer: [], bash: [] }
  private readonly processGroups = new Map<number, GroupOwner>()
  private measuredGroups = new Map<number, Weight>()
  private machine = initialMachine()
  private ledger = emptyLedger()
  private sequence = 0
  private routerWaiting?: { pool: PoolName; flow?: LeaseFlow }
  private exitReservedUntil = 0
  private exiting: ReadonlySet<string> = new Set()
  private controllerDir?: string
  private timer?: NodeJS.Timeout
  private pending?: Promise<void>
  private closed = false
  private controller: AdmissionState
  private controllerDirty = true
  private storageWrite = Promise.resolve()
  private eventLoop = new EventLoopAdmission()
  private readonly ceiling: number
  private readonly initialLimit?: number
  private demand?: (limit: number) => AdmissionDemand | Promise<AdmissionDemand>
  private observeSample?: (machine: MachineResources) => void

  constructor(private readonly sampler: ResourceSampler,
    private readonly log: (level: 'info' | 'warn', message: string, meta?: unknown) => void = () => {},
    options: { initialLimit?: number; parallelism?: number } = {}) {
    this.ceiling = Math.max(1, Math.min(PI_CEILING, options.parallelism ?? PI_CEILING))
    this.initialLimit = options.initialLimit
    this.controller = initialAdmission(Date.now(), this.ceiling, this.initialLimit)
  }

  async useWorkspace(routerDir: string, demand?: (limit: number) => AdmissionDemand | Promise<AdmissionDemand>): Promise<void> {
    if (this.controllerDir === routerDir) {
      this.demand = demand
      return
    }
    await this.storageWrite
    const controller = await this.loadController(routerDir)
    if (this.closed) return
    this.controllerDir = routerDir
    this.demand = demand
    this.controller = controller.state
    this.controllerDirty = controller.dirty
    // Apply the latest host pressure immediately when a workspace is activated.
    if (this.machine.sampledAt !== null || this.machine.consecutiveFailures > 0) await this.updateController()
    await this.storageWrite
  }

  get activePi(): number { return this.leases['pi-worker'].size + this.leases.reviewer.size }
  get maxPi(): number { return this.ceiling }

  activeWorkerTodoIds(): ReadonlySet<string> {
    return new Set([...this.leases['pi-worker'].values()]
      .filter(({ lease }) => lease.owner.class === 'worker' && lease.owner.todoId)
      .map(({ lease }) => lease.owner.todoId!))
  }

  activeWorkerTicketKeys(): ReadonlySet<string> {
    return new Set([...this.leases['pi-worker'].values()]
      .filter(({ lease }) => lease.owner.class === 'worker' && lease.owner.ticketKey)
      .map(({ lease }) => lease.owner.ticketKey!))
  }

  /** Router work cannot block the tick on a lease. Retry deferred work on the next free sample. */
  takeWakeup(): boolean {
    if (!this.routerWaiting) return false
    const { pool, flow } = this.routerWaiting
    if (pool === 'bash' ? !this.canGrant('bash', { class: 'router', flow }) : !(flow === 'intake' ? this.dispatchCapacity([]) : this.availableWorkerSlots())) return false
    this.routerWaiting = undefined
    return true
  }

  private expireEventLoop(now: number): void {
    if (this.eventLoop.expire(now)) this.log('warn', 'event loop delay samples missing')
  }

  observeEventLoop(window: EventLoopWindow): void {
    if (this.closed) return
    const deferred = this.eventLoop.deferred
    if (this.eventLoop.observe(window, performance.now())) this.log('warn', 'event loop delay samples missing')
    if (deferred && !this.eventLoop.deferred) this.drainQueues()
  }

  resetEventLoop(): void {
    const deferred = this.eventLoop.deferred
    this.eventLoop = new EventLoopAdmission()
    if (deferred) this.drainQueues()
  }

  start(observeSample?: (machine: MachineResources) => void): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (!this.timer) {
      this.observeSample = observeSample
      this.timer = setInterval(() => { void this.sample() }, SAMPLE_INTERVAL_MS)
      this.timer.unref()
    }
    return this.sample()
  }

  admission(reservation?: Lease, options?: { ignoreEventLoopDelay?: boolean }): AdmissionView {
    const { limit, zone, reason, changedAt } = this.controller
    this.expireEventLoop(performance.now())
    // The first Worker must still qualify for idle admission when it rechecks its own reservation.
    const reserved = reservation && this.leases['pi-worker'].get(reservation.id)?.lease === reservation
    const idle = this.activePi === (reserved ? 1 : 0) && this.leases.bash.size === 0
    const allowEventLoopDelay = Boolean(reserved && options?.ignoreEventLoopDelay)
    return { open: !this.closed && zone !== 'brake' && (idle || allowEventLoopDelay || !this.eventLoop.deferred), limit, zone, ...(reason && { reason }), changedAt }
  }

  availableWorkerSlots(running = this.activePi): number {
    const { open, limit } = this.admission()
    if (this.queues['pi-worker'].length || this.queues.reviewer.length) return 0
    if (this.computeBrake) return running === 0 && this.canUseBrakeSlot('pi-worker', { class: 'worker', flow: 'intake' }) ? 1 : 0
    if (!open || this.congested()) return 0
    const active = Math.max(running, this.activePi)
    return Math.max(0, Math.min(limit - active, 2 * (limit - this.leases.bash.size) - active))
  }

  /** Tickets whose delivery can run now. Each holds back one place from intake until it has freed its resources.
   * One place always stays open: deliveries have their own lane, so a delivery that keeps deferring cannot stop all intake. */
  setExiting(tickets: Iterable<string>): void {
    this.exiting = new Set(tickets)
    this.drainQueues()
  }

  /** Keep a place for the handoff between a Worker's exit and its Bot entering the Pi queue, and for each delivery.
   * Deduplicate against real reservations so a ticket never pays twice for that transition. */
  dispatchCapacity(handoffs: Iterable<string>): number {
    const pending = this.unleased(handoffs)
    return this.availableWorkerSlots(this.activePi + pending.size + this.exitReserve(pending))
  }

  private exitReserve(counted?: ReadonlySet<string>): number {
    if (this.computeBrake) return 0
    const exits = [...this.unleased(this.exiting)].filter(key => !counted?.has(key))
    return Math.min(exits.length, this.controller.limit - 1)
  }

  private unleased(tickets: Iterable<string>): Set<string> {
    const pending = new Set(tickets)
    for (const pool of ['pi-worker', 'reviewer'] as const) for (const { lease } of this.leases[pool].values()) {
      if (lease.owner.ticketKey) pending.delete(lease.owner.ticketKey)
    }
    return pending
  }

  canDispatch(handoffs: Iterable<string>): boolean {
    if (this.dispatchCapacity(handoffs)) return true
    this.awaitWakeup('pi-worker', 'intake')
    return false
  }

  /** Other work never replaces a waiting delivery. */
  private awaitWakeup(pool: PoolName, flow?: LeaseFlow): void {
    if (this.routerWaiting?.flow !== 'exit') this.routerWaiting = { pool, flow }
  }

  private congested(): boolean {
    return this.queues.bash.some(request => Date.now() - request.requestedAt >= 60_000)
  }

  private async loadController(dir: string): Promise<{ state: AdmissionState; dirty: boolean }> {
    try {
      const saved = JSON.parse(await readFile(join(dir, CONTROLLER_FILE), 'utf8')) as AdmissionState
      if (!Number.isSafeInteger(saved.limit) || saved.limit < 1 || !ADMISSION_ZONES.includes(saved.zone)
        || !Number.isSafeInteger(saved.changedAt) || saved.changedAt < 0) {
        throw new Error('Invalid admission controller state')
      }
      const state = { limit: Math.min(saved.limit, this.ceiling), zone: saved.zone, changedAt: saved.changedAt,
        lastDecreaseAt: Number.isFinite(saved.lastDecreaseAt) ? saved.lastDecreaseAt : saved.zone === 'brake' ? saved.changedAt : undefined }
      return { state, dirty: saved.limit > this.ceiling }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.log('warn', 'admission controller could not be loaded', error)
      return { state: initialAdmission(Date.now(), this.ceiling, this.initialLimit), dirty: true }
    }
  }

  private saveBudgetFile(dir: string, name: string, data: unknown, onError: (error: unknown) => void): void {
    this.storageWrite = this.storageWrite.then(async () => {
      const temporary = join(dir, `.${name}.${randomUUID()}.tmp`)
      await mkdir(dir, { recursive: true, mode: 0o700 })
      try {
        await writeFile(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode: 0o600 })
        const target = join(dir, name)
        for (let attempt = 0; ; attempt++) {
          try { await rename(temporary, target); break } catch (error) {
            const code = (error as NodeJS.ErrnoException).code
            if (attempt >= 50 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) throw error
            await delay(50)
          }
        }
      } finally { await rm(temporary, { force: true }) }
    }).catch(onError)
  }

  private async updateController(): Promise<void> {
    const previous = this.controller
    const now = Date.now()
    let demand: AdmissionDemand | undefined
    if (previous.greenSince !== undefined && now - previous.greenSince >= GREEN_WINDOW_MS && previous.limit < this.ceiling) {
      if (POOLS.some(pool => this.queues[pool].length) || this.routerWaiting) {
        demand = { backlog: true, running: previous.limit }
      } else {
        try { demand = await this.demand?.(previous.limit) } catch (error) { this.log('warn', 'admission backlog could not be read', error) }
      }
      if (this.closed || this.controller !== previous) return
    }
    const next = advanceAdmission(previous, this.machine, now, this.ceiling, demand)
    this.controller = next
    this.controllerDirty ||= next.limit !== previous.limit || next.zone !== previous.zone || next.changedAt !== previous.changedAt
    const dir = this.controllerDir
    if (!dir || !this.controllerDirty) return
    const { limit, zone, changedAt, lastDecreaseAt } = next
    this.controllerDirty = false
    this.saveBudgetFile(dir, CONTROLLER_FILE, { limit, zone, changedAt, lastDecreaseAt }, error => {
      if (this.controllerDir === dir) this.controllerDirty = true
      this.log('warn', 'admission controller could not be saved', error)
    })
  }

  trackGroup(pgid: number, owner: GroupOwner): () => void {
    if (this.closed || pgid <= 1) return () => {}
    this.processGroups.set(pgid, owner)
    return () => { this.processGroups.delete(pgid) }
  }

  sample(): Promise<void> {
    if (this.closed) return Promise.resolve()
    this.pending ??= this.collect().finally(() => { this.pending = undefined })
    return this.pending.then(() => this.storageWrite)
  }

  private async collect(): Promise<void> {
    let sample
    try {
      sample = await this.sampler.sample()
    } catch (error) {
      if (this.closed) return
      this.machine = { ...this.machine, stale: true, consecutiveFailures: this.machine.consecutiveFailures + 1 }
      this.log('warn', 'resource sample failed', error)
    }
    if (this.closed) return
    const groups = new Map(this.processGroups)
    for (const pool of POOLS) for (const entry of this.leases[pool].values()) {
      if (entry.pgid !== undefined) groups.set(entry.pgid, groupOwner(entry.lease))
    }
    if (sample) {
      this.machine = sample.machine
      const attributed = attributeProcesses(sample.processes, groups)
      this.ledger = { ...attributed.ledger, stateDiskMB: sample.stateDiskMB, stateDiskStale: sample.stateDiskStale ?? sample.stateDiskMB === null }
      this.measuredGroups = attributed.groups
    }
    for (const pool of POOLS) for (const entry of this.leases[pool].values()) {
      if (entry.pgid === undefined) continue
      if (!groupExists(entry.pgid)) {
        if (pool !== 'bash' || entry.lease.owner.class === 'router') {
          // Pi releases after settlement. Router CI groups may still have more commands.
          delete entry.pgid
          continue
        }
        this.log('info', 'lease_reclaimed', { id: entry.lease.id, pool, pgid: entry.pgid })
        this.release(entry)
      }
    }
    await this.updateController()
    this.expireEventLoop(performance.now())
    this.drainQueues()
    this.observeSample?.(this.machine)
  }

  snapshot(): ResourceSnapshot {
    const pools = this.pools()
    const controller = this.admission()
    const eventLoop = { sampleAgeMs: this.eventLoop.age(performance.now()),
      ...(this.eventLoop.deferred && { reason: 'event_loop_delay' as const }) }
    return { controller, eventLoop, machine: { ...this.machine }, ledger: structuredClone(this.ledger), pools, remaining: this.remaining(pools) }
  }

  private pools(): Record<PoolName, PoolResources> {
    return { 'pi-worker': this.poolResources('pi-worker'), reviewer: this.poolResources('reviewer'), bash: this.poolResources('bash') }
  }

  private poolResources(pool: PoolName): PoolResources {
    const reserved = emptyWeight()
    for (const { lease, pgid } of this.leases[pool].values()) {
      const measured = pgid === undefined ? undefined : this.measuredGroups.get(pgid)
      reserved.memMB += Math.max(0, lease.weight.memMB - (measured?.memMB ?? 0))
      reserved.cores += Math.max(0, lease.weight.cores - (measured?.cores ?? 0))
    }
    const oldest = this.queues[pool][0]
    return { active: this.leases[pool].size, queued: this.queues[pool].length, units: units(pool),
      oldestWaitMs: oldest ? Math.max(0, Date.now() - oldest.requestedAt) : 0, weight: { ...this.weight(pool) }, reserved }
  }

  private remaining(pools: Record<PoolName, PoolResources>): Weight {
    const { memoryTotalMB, cores, rawMemUsedPct, rawCpuBusyPct } = this.machine
    const reserved = emptyWeight()
    for (const pool of POOLS) addWeight(reserved, pools[pool].reserved)
    return {
      memMB: rawMemUsedPct === null ? 0 : memoryRedlineMB(memoryTotalMB) - rawMemUsedPct / 100 * memoryTotalMB - reserved.memMB,
      cores: rawCpuBusyPct === null ? 0 : (CPU_REDLINE - rawCpuBusyPct / 100) * cores - reserved.cores,
    }
  }

  private weight(pool: PoolName): Weight { return pool === 'bash' ? emptyWeight() : PI_WEIGHT }

  private diskBrakeAllows(owner: LeaseOwner, options?: { ignoreEventLoopDelay?: boolean }): boolean {
    if (this.controller.zone !== 'brake' || this.controller.reason !== 'disk') return false
    if (this.eventLoop.deferred && !options?.ignoreEventLoopDelay) return false
    if (owner.class === 'worker' && owner.flow === 'intake') return false
    if ((owner.class === 'worker' || owner.class === 'router') && !owner.ticketKey && !owner.todoId && owner.flow !== 'exit') return false
    return true
  }

  private get computeBrake(): boolean {
    const { zone, reason } = this.controller
    return zone === 'brake' && (reason === 'cpu' || reason === 'memory')
  }

  /** Pi sessions share one slot and all commands share another. A reservation already occupies its slot. */
  private canUseBrakeSlot(pool: PoolName, owner: LeaseOwner, reserved = false): boolean {
    if (this.closed || this.eventLoop.deferred) return false
    if (pool === 'bash') {
      if (!reserved && owner.flow !== 'exit' && this.exiting.size && Date.now() < this.exitReservedUntil) return false
      return this.leases.bash.size === (reserved ? 1 : 0)
    }
    // CPU or memory pressure can mask a simultaneous disk brake.
    const { diskFreeGB } = this.machine
    if (owner.class === 'worker' && owner.flow === 'intake' && diskFreeGB !== null && diskFreeGB < MIN_ADMISSION_DISK_GB) return false
    return this.activePi === (reserved ? 1 : 0)
  }

  private canStartReserved(lease: Lease, options?: { ignoreEventLoopDelay?: boolean }): boolean {
    const { open, limit } = this.admission(lease, options)
    if (this.computeBrake) return this.canUseBrakeSlot(lease.pool, lease.owner, true)
    if (lease.pool === 'bash' && lease.owner.flow === 'exit') return true
    return open && (lease.pool === 'bash' || this.activePi <= limit) || this.diskBrakeAllows(lease.owner, options)
  }

  canStartWorker(lease?: Lease, options?: { ignoreEventLoopDelay?: boolean }): boolean {
    return lease?.active ? this.canStartReserved(lease, options) : this.availableWorkerSlots() > 0
  }

  private canGrant(pool: PoolName, owner: LeaseOwner, bashClass: BashRequestClass = 'regular'): boolean {
    if (this.closed) return false
    const shell = pool === 'bash'
    const router = owner.class === 'router'
    const { open, limit } = this.admission()
    if (this.computeBrake) return this.canUseBrakeSlot(pool, owner)
    if (shell && owner.flow === 'exit' && this.canGuaranteedExit()) return true
    const admissionOpen = open || this.diskBrakeAllows(owner)
    // One child can always drain its parent, even after a multiplicative decrease.
    if (shell && !this.leases.bash.size) return !router || admissionOpen
    // Keep a bounded quick lane for read-only queries while admission is open.
    if (shell && !router && open) {
      const active = this.leases.bash.size
      const hasQuick = [...this.leases.bash.values()].some(entry => entry.bashClass === 'quick')
      const hasRegular = [...this.leases.bash.values()].some(entry => entry.bashClass === 'regular')
      const cost = units(pool)
      if (this.activePi + 2 * active + cost <= 2 * limit) return true
      const capacity = Math.min(2, Math.floor(limit))
      if (bashClass === 'quick') return capacity >= 2 && !hasQuick
      return active < capacity && !hasRegular
    }
    // Sessions use one scheduling unit and commands two. Idle sessions
    // leave room for their commands without estimating shell resource peaks.
    const cost = units(pool)
    if (!admissionOpen || this.activePi + 2 * this.leases.bash.size + cost > 2 * limit) return false
    if (!shell) return this.activePi + (owner.flow === 'intake' ? this.exitReserve() : 0) < limit && !this.congested()
    return true
  }

  /** Outside a compute brake, the first delivery can always run alongside other commands to release its worktree. */
  private canGuaranteedExit(): boolean {
    const { zone, reason } = this.controller
    if (this.closed || [...this.leases.bash.values()].some(entry => entry.lease.owner.flow === 'exit')) return false
    return zone !== 'brake' || reason === 'disk' || !this.leases.bash.size
  }

  tryAcquire(pool: PoolName, owner: LeaseOwner, bashClass: BashRequestClass = 'regular'): Lease | undefined {
    if (this.closed) return undefined
    if (this.canGrant(pool, owner, bashClass)) return this.grant(pool, owner, Date.now(), bashClass)
    if (owner.class === 'router' || pool !== 'bash' && owner.todoId) this.awaitWakeup(pool, owner.flow)
    return undefined
  }

  acquire(pool: PoolName, owner: LeaseOwner, opts?: { signal?: AbortSignal; bashClass?: BashRequestClass; onQueued?: () => void }): Promise<Lease> {
    const signal = opts?.signal
    const bashClass = pool === 'bash' ? opts?.bashClass ?? 'regular' : 'regular'
    if (signal?.aborted) return Promise.reject(abortError())
    if (this.closed) return Promise.reject(new Error('Resource budget is closed'))
    if (pool === 'bash' && owner.class === 'router' && owner.flow !== 'exit') {
      const immediate = this.tryAcquire(pool, owner, bashClass)
      return immediate ? Promise.resolve(immediate) : Promise.reject(new Error('Router resource requests must be nonblocking'))
    }
    if (this.canGrant(pool, owner, bashClass)) return Promise.resolve(this.grant(pool, owner, Date.now(), bashClass))
    return new Promise((resolve, reject) => {
      const queue = this.queues[pool]
      const abort = () => {
        const index = queue.indexOf(request)
        if (index < 0) return
        queue.splice(index, 1)
        request.detachAbort()
        reject(abortError())
        this.drainQueues()
      }
      const request = { sequence: this.sequence++, owner: { ...owner }, bashClass, requestedAt: Date.now(), resolve, reject,
        detachAbort: () => signal?.removeEventListener('abort', abort) }
      queue.push(request)
      signal?.addEventListener('abort', abort, { once: true })
      try { opts?.onQueued?.() } catch (error) {
        abort()
        this.log('warn', 'resource queue observer failed', error)
      }
    })
  }

  /** Account for a verified existing process. This never authorizes a spawn. */
  observeWorker(owner: LeaseOwner, pid: number): Lease | undefined {
    if (this.closed || !groupExists(pid)) return undefined
    const lease = this.grant('pi-worker', owner, Date.now())
    lease.attach(pid)
    return lease
  }

  private grant(pool: PoolName, owner: LeaseOwner, requestedAt: number, bashClass: BashRequestClass = 'regular'): Lease {
    const id = randomUUID()
    const grantedAt = Date.now()
    if (this.computeBrake && pool === 'bash' && owner.flow === 'exit') {
      this.exitReservedUntil = 0
      if (this.routerWaiting?.flow === 'exit') this.routerWaiting = undefined
    }
    const leases = this.leases[pool]
    let ciStarted = false
    const lease: Lease = { id, pool, owner: { ...owner }, weight: { ...this.weight(pool) }, grantedAt, queuedMs: grantedAt - requestedAt,
      get active() { return leases.has(id) },
      startCi: () => {
        if (!lease.active) return false
        ciStarted ||= this.canStartReserved(lease)
        return ciStarted
      },
      attach: pgid => {
        if (lease.active && Number.isSafeInteger(pgid) && pgid > 1) entry.pgid = pgid
        return () => { if (entry.pgid === pgid) delete entry.pgid }
      },
      release: () => { if (this.release(entry)) this.drainQueues() },
    }
    const entry: ActiveLease = { lease, bashClass }
    leases.set(id, entry)
    return lease
  }

  private release({ lease }: ActiveLease): boolean {
    if (!this.leases[lease.pool].delete(lease.id)) return false
    // Allow one second for the Router wakeup and one for its retry. A skipped retry must not stall Bash.
    if (lease.pool === 'bash' && !this.leases.bash.size && this.computeBrake && this.routerWaiting?.flow === 'exit') {
      this.exitReservedUntil = Date.now() + 2 * SAMPLE_INTERVAL_MS
    }
    return true
  }

  private drainQueues(): void {
    if (this.closed) return
    const now = Date.now()
    const waiting = POOLS.flatMap(pool => this.queues[pool].map(request => ({ pool, request })))
    const computeBrake = this.computeBrake
    waiting.sort(({ request: a }, { request: b }) => rank(a, now, computeBrake) - rank(b, now, computeBrake) || a.sequence - b.sequence)
    for (const { pool, request } of waiting) {
      if (!this.canGrant(pool, request.owner, request.bashClass)) continue
      const queue = this.queues[pool]
      queue.splice(queue.indexOf(request), 1)
      request.detachAbort()
      request.resolve(this.grant(pool, request.owner, request.requestedAt, request.bashClass))
    }
  }

  close(): Promise<void> {
    if (this.closed) return this.storageWrite
    this.closed = true
    clearInterval(this.timer)
    this.processGroups.clear()
    for (const pool of POOLS) {
      for (const request of this.queues[pool].splice(0)) {
        request.detachAbort()
        request.reject(abortError())
      }
      for (const entry of this.leases[pool].values()) this.release(entry)
    }
    const samplerClose = Promise.resolve(this.sampler.close?.()).catch(() => {})
    return Promise.all([this.storageWrite, samplerClose]).then(() => {})
  }
}
