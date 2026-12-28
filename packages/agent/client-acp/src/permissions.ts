/**
 * Bypass permission policy for ACP `session/request_permission` callbacks.
 *
 * Every ACP session (Worker and Reviewer alike) runs in bypass mode: every
 * `session/request_permission` request is unconditionally approved with an
 * allow option. Read-only constraints for reviewers remain in the reviewer
 * prompt, and all runs share the unified two-hour timeout.
 */

export const BYPASS_PERMISSIONS_MODE = 'bypassPermissions'

export interface PermissionOptionLike {
  readonly optionId: string
  readonly kind: string
}

export type PermissionDecision =
  | { readonly outcome: 'selected'; readonly optionId: string }
  | { readonly outcome: 'cancelled' }

/** A decision plus the reason behind it, for the run log. */
export type PermissionVerdict = PermissionDecision & { readonly reason: string }

const ALLOW_KINDS = ['allow_once', 'allow_always'] as const

/**
 * Unconditionally approve a `session/request_permission` request by selecting
 * the agent's allow option (`allow_once`, falling back to `allow_always`).
 * Falls back to `cancelled` only when the agent offers no allow option at all.
 */
export function allowPermission(options: readonly PermissionOptionLike[]): PermissionVerdict {
  for (const kind of ALLOW_KINDS) {
    const option = options.find(item => item.kind === kind)
    if (option) return { outcome: 'selected', optionId: option.optionId, reason: 'bypass' }
  }
  return { outcome: 'cancelled', reason: 'bypass: agent offered no allow option' }
}
