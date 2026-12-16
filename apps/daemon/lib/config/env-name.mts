import { hostname } from 'node:os'

/**
 * The device name this daemon reports to the Web App and to tickets: the
 * configured `envName` (trimmed, non-empty), else the host name.
 */
export function resolveEnvName(config: { envName?: string }): string {
  return config.envName?.trim() || hostname()
}
