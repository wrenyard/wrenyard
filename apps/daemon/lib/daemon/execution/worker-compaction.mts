/**
 * Managed context compaction threshold for Pi sessions.
 *
 * Pi starts auto-compaction when the projected context exceeds
 * `contextWindow - reserveTokens`. A 1M-window model therefore only compacts
 * near its full window. Wrenyard narrows the window every managed session sees
 * to `threshold + reserveTokens`, so the trigger lands on the configured
 * threshold while models that already fit under it keep their own window.
 *
 * The daemon loads this extension with `-e` on every Pi launch (Workers,
 * Reviewers, Planners, Ticket-Bots, Channel-Bots, Bot tasks, and interactive
 * sessions), so the user's global Pi settings and model registry stay
 * untouched.
 */
import { DEFAULT_COMPACTION_THRESHOLD_TOKENS } from '../../config/types.mts'

/** Default context tokens at which a managed Pi session auto-compacts. */
export const WORKER_COMPACTION_THRESHOLD = DEFAULT_COMPACTION_THRESHOLD_TOKENS

/** Pi's built-in `compaction.reserveTokens`, used when the user set none. */
const DEFAULT_RESERVE_TOKENS = 16_384

/** Source text of the managed compaction extension. */
export function workerCompactionExtension(threshold: number = WORKER_COMPACTION_THRESHOLD): string {
  return `export default function(pi) {
  const threshold = ${threshold}
  const apply = (_, ctx) => {
    if (!ctx.model) return
    const compaction = pi.getSettings().compaction
    const modelKey = ctx.model.provider && ctx.model.id ? \`\${ctx.model.provider}/\${ctx.model.id}\` : undefined
    const override = modelKey ? compaction?.modelOverrides?.[modelKey]?.reserveTokens : undefined
    const reserve = override ?? compaction?.reserveTokens ?? ${DEFAULT_RESERVE_TOKENS}
    const limit = threshold + reserve
    // Idempotent: a window already at or under the limit is left as it is.
    if (ctx.model.contextWindow > limit) ctx.model.contextWindow = limit
  }
  pi.on('session_start', apply)
  pi.on('before_agent_start', apply)
}
`
}
