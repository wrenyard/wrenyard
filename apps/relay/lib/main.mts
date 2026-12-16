import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { RELAY_MIN_TOKEN_LENGTH } from '@wrenyard/protocol/relay'
import { createRelayServer } from './server.mts'

export const DEFAULT_WEB_ORIGIN = 'https://app.wrenyard.com'

export interface RelayEnv {
  token: string
  host: string
  port: number
  allowedOrigins: string[]
}

/**
 * The relay's run configuration from its environment: `WRENYARD_RELAY_TOKEN` (required),
 * `WRENYARD_RELAY_HOST`, `WRENYARD_RELAY_PORT` and `WRENYARD_RELAY_ALLOWED_ORIGINS`. A missing or
 * unusable value is a startup error. The token is never read from the command line.
 */
export function readRelayEnv(env: NodeJS.ProcessEnv = process.env): RelayEnv {
  const token = env.WRENYARD_RELAY_TOKEN?.trim() ?? ''
  if (!token) throw new Error('WRENYARD_RELAY_TOKEN is missing: set it to the shared device credential of this relay')
  if (token.length < RELAY_MIN_TOKEN_LENGTH) {
    throw new Error(`WRENYARD_RELAY_TOKEN is too short: the shared device credential needs at least ${RELAY_MIN_TOKEN_LENGTH} characters (openssl rand -hex 32)`)
  }
  const port = Number(env.WRENYARD_RELAY_PORT || 47900)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('WRENYARD_RELAY_PORT must be a port number')
  const allowedOrigins = (env.WRENYARD_RELAY_ALLOWED_ORIGINS || DEFAULT_WEB_ORIGIN).split(',').map(origin => origin.trim()).filter(Boolean)
  if (allowedOrigins.length === 0 || !allowedOrigins.every(isExactHttpsOrigin)) {
    throw new Error('WRENYARD_RELAY_ALLOWED_ORIGINS requires comma-separated exact HTTPS origins')
  }
  return { token, host: env.WRENYARD_RELAY_HOST || '127.0.0.1', port, allowedOrigins }
}

function isExactHttpsOrigin(value: string): boolean {
  return URL.canParse(value) && new URL(value).protocol === 'https:' && new URL(value).origin === value
}

async function main() {
  const config = readRelayEnv()
  const relay = await createRelayServer({ ...config, log: line => { console.log(line) } })
  console.log(`relay: listening host=${config.host} port=${relay.port}`)
  for (const signal of ['SIGTERM', 'SIGINT'] as const) {
    process.once(signal, () => {
      relay.close().then(() => process.exit(0), (error: unknown) => {
        console.error(`relay: ${error instanceof Error ? error.message : String(error)}`)
        process.exit(1)
      })
    })
  }
}

const isMain = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  main().catch((error: unknown) => {
    console.error(`relay: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 1
  })
}
