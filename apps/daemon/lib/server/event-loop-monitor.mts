import { monitorEventLoopDelay } from 'node:perf_hooks'
import type { AdmissionView } from '@wrenyard/protocol/workspace'
import { roundMs, startStallContext } from '../core/diagnostics/stall-context.mts'
import { EVENT_LOOP_WINDOW_MS, type EventLoopWindow } from '../core/resources/event-loop-admission.mts'

const DEFAULT_WARN_MS = 200
const STALL_MS = 500

/** Sample one histogram for both admission and stall diagnostics. */
export function startEventLoopDelayMonitor(opts: {
  log: (level: 'warn', msg: string, meta?: unknown) => void
  admission?: () => AdmissionView
  intervalMs?: number
  warnMs?: number
  onWindow?: (window: EventLoopWindow) => void
  onStop?: () => void
}): () => void {
  const intervalMs = opts.intervalMs ?? EVENT_LOOP_WINDOW_MS
  const warnMs = opts.warnMs ?? DEFAULT_WARN_MS
  const context = startStallContext(opts.log)
  const histogram = monitorEventLoopDelay()
  histogram.enable()

  let lastSample = performance.now()
  let sequence = 0
  const timer = setInterval(() => {
    const startedAt = lastSample
    const sampledAt = performance.now()
    lastSample = sampledAt
    const elapsedMs = sampledAt - startedAt
    const lagMs = Math.max(0, elapsedMs - intervalMs)
    // perf_hooks histogram values are nanoseconds.
    const { count } = histogram
    const meanMs = histogram.mean / 1e6
    const p99Ms = histogram.percentile(99) / 1e6
    const maxMs = histogram.max / 1e6
    histogram.reset()
    opts.onWindow?.({ sequence: ++sequence, sampledAt, count, p99Ms, maxMs, elapsedMs, lagMs })
    if ((count > 0 && (p99Ms >= warnMs || maxMs >= STALL_MS)) || lagMs >= STALL_MS) {
      context.window(startedAt, sampledAt, () => ({
        windowMs: roundMs(elapsedMs), timerLagMs: roundMs(lagMs), count,
        meanMs: count ? roundMs(meanMs) : null,
        p99Ms: count ? roundMs(p99Ms) : null,
        maxMs: count ? roundMs(maxMs) : null,
        admission: opts.admission?.(),
      }))
    }
  }, intervalMs).unref()

  let stopped = false
  return () => {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    histogram.disable()
    context.stop()
    opts.onStop?.()
  }
}
