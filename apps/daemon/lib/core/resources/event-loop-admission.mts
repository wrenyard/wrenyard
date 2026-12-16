export const EVENT_LOOP_WINDOW_MS = 5_000
const MISSING_AFTER_MS = 3 * EVENT_LOOP_WINDOW_MS

export interface EventLoopWindow {
  sequence: number
  sampledAt: number
  count: number
  p99Ms: number
  maxMs: number
  elapsedMs: number
  lagMs: number
}

export class EventLoopAdmission {
  private sequence = 0
  private firstWindowAt?: number
  private lastValidAt?: number
  private high = 0
  private low = 0
  private missing = false
  deferred = false

  observe(window: EventLoopWindow, now: number): boolean {
    if (window.sequence <= this.sequence) return this.expire(now)
    if (window.sequence !== this.sequence + 1 || window.elapsedMs >= 2 * EVENT_LOOP_WINDOW_MS) this.resetStreaks()
    this.sequence = window.sequence
    this.firstWindowAt ??= window.sampledAt - window.elapsedMs
    const expired = this.expire(now)
    if (window.count <= 0 || window.elapsedMs >= MISSING_AFTER_MS || now - window.sampledAt >= MISSING_AFTER_MS) {
      this.resetStreaks()
      return expired
    }
    this.lastValidAt = window.sampledAt
    this.missing = false
    this.high = window.p99Ms > 200 ? this.high + 1 : 0
    this.low = window.p99Ms < 100 && window.lagMs < 100 ? this.low + 1 : 0
    if (this.high >= 2) this.deferred = true
    if (this.low >= 3) this.deferred = false
    return expired
  }

  /** Returns true once per period without a valid window. */
  expire(now: number): boolean {
    const reference = this.lastValidAt ?? this.firstWindowAt
    if (reference === undefined || now - reference < MISSING_AFTER_MS || this.missing) return false
    this.resetStreaks()
    this.deferred = false
    this.missing = true
    return true
  }

  age(now: number): number | null {
    return this.lastValidAt === undefined ? null : now - this.lastValidAt
  }

  private resetStreaks(): void {
    this.high = 0
    this.low = 0
  }
}
