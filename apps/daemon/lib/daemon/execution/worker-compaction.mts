/**
 * Managed context compaction threshold for coding Worker sessions.
 *
 * Pi starts auto-compaction when the projected context exceeds
 * `contextWindow - reserveTokens`. A 1M-window model therefore only compacts
 * near its full window. Wrenyard narrows the window a Worker sees to
 * `WORKER_COMPACTION_THRESHOLD + reserveTokens`, so the trigger lands on the
 * threshold while models that already fit under it keep their own window.
 *
 * The daemon loads this extension with `-e` on every Worker launch, so the
 * user's global Pi settings and model registry stay untouched.
 */

/** Context tokens at which a coding Worker session auto-compacts. */
export const WORKER_COMPACTION_THRESHOLD = 500_000

/** Pi's built-in `compaction.reserveTokens`, used when the user set none. */
const DEFAULT_RESERVE_TOKENS = 16_384

/** Source text of the Worker compaction extension. */
export function workerCompactionExtension(threshold: number = WORKER_COMPACTION_THRESHOLD): string {
  return `export default function(pi) {
  const threshold = ${threshold}
  // The reserve is read once from the effective settings, before the first prompt narrows the window.
  let reserve
  const apply = (_, ctx) => {
    if (!ctx.model) return
    reserve ??= pi.getSettings().compaction?.reserveTokens ?? ${DEFAULT_RESERVE_TOKENS}
    const limit = threshold + reserve
    // Idempotent: a window already at or under the limit is left as it is.
    if (ctx.model.contextWindow > limit) ctx.model.contextWindow = limit
  }
  pi.on('session_start', apply)
  pi.on('before_agent_start', apply)
}
`
}
