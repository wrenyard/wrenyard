/**
 * Helpers for normalizing Git command-line arguments in managed background operations.
 */

const CHECKOUT_WORKERS_CONFIG = 'checkout.workers=1'
const EXPLICIT_CHECKOUT_WORKERS_RE = /^checkout\.workers(?:=|$)/iu
const GLOBAL_VALUE_FLAGS = new Set(['-C', '--git-dir', '--work-tree', '--namespace', '--super-prefix'])

/** Returns true when `args` already explicitly configures `checkout.workers` before the Git subcommand. */
function hasExplicitCheckoutWorkers(args: readonly string[]): boolean {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]
    if (arg === '--') return false
    if (arg === '-c') {
      const value = args[i + 1]
      if (value !== undefined && EXPLICIT_CHECKOUT_WORKERS_RE.test(value)) return true
      i += 1
      continue
    }
    if (arg.startsWith('-c') && arg.length > 2) {
      if (EXPLICIT_CHECKOUT_WORKERS_RE.test(arg.slice(2))) return true
      continue
    }
    if (arg === '--config-env') {
      const value = args[i + 1]
      if (value !== undefined && EXPLICIT_CHECKOUT_WORKERS_RE.test(value)) return true
      i += 1
      continue
    }
    if (arg.startsWith('--config-env=')) {
      if (EXPLICIT_CHECKOUT_WORKERS_RE.test(arg.slice('--config-env='.length))) return true
      continue
    }
    if (GLOBAL_VALUE_FLAGS.has(arg)) {
      i += 1
      continue
    }
    if (arg.startsWith('-')) continue
    // First non-option token is the Git subcommand; global `-c` flags precede it.
    return false
  }
  return false
}

/**
 * Injects `-c checkout.workers=1` for managed background Git invocations unless
 * the caller already explicitly passed a `checkout.workers` config override.
 */
export function withCheckoutWorkersLimit(args: readonly string[]): readonly string[] {
  return hasExplicitCheckoutWorkers(args) ? args : ['-c', CHECKOUT_WORKERS_CONFIG, ...args]
}
