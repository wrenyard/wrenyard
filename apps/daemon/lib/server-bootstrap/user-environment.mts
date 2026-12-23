import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { userInfo } from 'node:os'
import { posix, win32 } from 'node:path'
import { signalProcessTree } from '@wrenyard/execution'
import { writeDaemonLog } from '../daemon/daemon-log.mts'

const PROBE_TIMEOUT_MS = 5_000
const CONTROLLED_VARIABLE = /^(?:WRENYARD|PI)_/i
// Never pull ambient credentials from a login shell into the long-lived daemon and its child processes.
const SENSITIVE_VARIABLE = /(?:^|_)(?:TOKEN|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|API_KEY|ACCESS_KEY|AUTH_KEY|AUTH_CONFIG|CLIENT_SECRET|SESSION_KEY|CONNECTION_STRING|CREDENTIAL|CREDENTIALS|COOKIE|BEARER|JWT|DSN|SIGNING_KEY)(?:_|$)/i
const SENSITIVE_VALUE = /(?:[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]+@|-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)/i
const SHELL_VARIABLES = new Set(['_', 'SHLVL', 'PWD', 'OLDPWD'])
// The registry holds machine defaults for some of these, such as USERNAME=SYSTEM.
const WINDOWS_SESSION_VARIABLES = new Set(['USERNAME', 'USERDOMAIN', 'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH',
  'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP'])
const WINDOWS_PROBE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false',
  "@{ Machine = [Environment]::GetEnvironmentVariables('Machine'); User = [Environment]::GetEnvironmentVariables('User') } | ConvertTo-Json -Compress",
].join('; ')

export interface UserEnvironmentOptions {
  env?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  account?: () => { homedir: string; shell: string | null }
  spawn?: (file: string, args: readonly string[], options: SpawnOptions) => ChildProcess
  kill?: typeof signalProcessTree
  log?: (level: 'info' | 'warn', message: string) => void
}

interface Probe {
  file: string
  args: string[]
  cwd?: string
  /** Returns undefined until the output is complete. */
  parse(output: string, ended: boolean): Map<string, string> | undefined
}

/** A failure whose message is safe to log: it never contains probe output or variable values. */
class ProbeFailure extends Error {}

/**
 * Merge the user's login shell or Windows registry environment into `env`.
 * A failed probe leaves `env` unchanged and never rejects. A redirected home
 * directory marks an isolated environment, which is not probed.
 */
export async function inheritUserEnvironment(options: UserEnvironmentOptions = {}): Promise<void> {
  const { env = process.env, platform = process.platform, account = userInfo, log = writeDaemonLog } = options
  const windows = platform === 'win32'
  try {
    const { homedir, shell } = account()
    if (isIsolated(windows ? env.USERPROFILE : env.HOME, homedir, windows)) return
    const probe = windows ? windowsProbe() : shellProbe(env.SHELL || shell, homedir)
    const values = await runProbe(probe, env, windows, options.spawn ?? spawn, options.kill ?? signalProcessTree)
    const changed = mergeUserEnvironment(env, values, windows)
    log('info', `user environment loaded (${changed} variables changed)`)
  } catch (error) {
    const reason = error instanceof ProbeFailure ? error.message : errorCode(error)
    log('warn', `user environment probe failed: ${reason}; continuing with the current environment`)
  }
}

function errorCode(error: unknown): string {
  return String((error as NodeJS.ErrnoException | undefined)?.code ?? 'unknown error')
}

function isIsolated(home: string | undefined, accountHome: string, windows: boolean): boolean {
  if (!home) return false
  return windows
    ? win32.resolve(home).toLowerCase() !== win32.resolve(accountHome).toLowerCase()
    : posix.resolve(home) !== posix.resolve(accountHome)
}

function shellProbe(shell: string | null, home: string): Probe {
  if (!shell) throw new ProbeFailure('no login shell')
  const start = `wrenyard-env-start-${randomUUID()}`
  const end = `wrenyard-env-end-${randomUUID()}`
  return {
    file: shell,
    args: ['-l', '-i', '-c', `printf '%s' '${start}' && /usr/bin/env -0 && printf '%s' '${end}'`],
    // Directory hooks in the profile must not pick up the daemon's own checkout.
    cwd: home,
    parse(output) {
      const from = output.indexOf(start)
      const to = from < 0 ? -1 : output.indexOf(end, from)
      if (to < 0) return undefined
      const values = new Map<string, string>()
      for (const entry of output.slice(from + start.length, to).split('\0')) {
        const separator = entry.indexOf('=')
        if (separator > 0) values.set(entry.slice(0, separator), entry.slice(separator + 1))
      }
      return values
    },
  }
}

function windowsProbe(): Probe {
  return {
    file: 'powershell.exe',
    args: ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROBE_SCRIPT],
    parse(output, ended) {
      if (!ended) return undefined
      let layers: { Machine?: unknown; User?: unknown } | null
      try { layers = JSON.parse(output.replace(/^\uFEFF/, '')) } catch { return undefined }
      const values = new Map<string, string>()
      const names = new Map<string, string>()
      for (const layer of [layers?.Machine, layers?.User]) {
        if (!layer || typeof layer !== 'object') return undefined
        for (const [name, value] of Object.entries(layer)) {
          if (typeof value !== 'string') continue
          const key = name.toUpperCase()
          const known = names.get(key) ?? name
          names.set(key, known)
          const machinePath = key === 'PATH' ? values.get(known) : undefined
          values.set(known, machinePath ? `${machinePath};${value}` : value)
        }
      }
      return values
    },
  }
}

function runProbe(probe: Probe, env: NodeJS.ProcessEnv, windows: boolean,
  start: NonNullable<UserEnvironmentOptions['spawn']>, kill: typeof signalProcessTree): Promise<Map<string, string>> {
  return new Promise((resolve, reject) => {
    // A separate process group keeps the interactive shell off the daemon's terminal and lets cleanup reach its children.
    const child = start(probe.file, probe.args, {
      cwd: probe.cwd, env, detached: !windows, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    })
    let output = ''
    let settled = false
    const settle = (): boolean => {
      if (settled) return false
      settled = true
      clearTimeout(timer)
      // Background processes from the profile can hold the pipe open.
      child.stdout?.destroy()
      child.unref()
      return true
    }
    const fail = (reason: string): void => {
      if (!settle()) return
      if (child.pid) void kill(child.pid, 'SIGKILL', () => child.kill('SIGKILL')).catch(() => {})
      reject(new ProbeFailure(reason))
    }
    const read = (ended: boolean): void => {
      const values = probe.parse(output, ended)
      if (values?.size) {
        if (settle()) resolve(values)
      } else if (values || ended) fail('invalid output')
    }
    const timer = setTimeout(() => fail(`timed out after ${PROBE_TIMEOUT_MS} ms`), PROBE_TIMEOUT_MS)
    child.stdout?.setEncoding('utf8')
    child.stdout?.on('data', chunk => {
      if (settled) return
      output += chunk
      read(false)
    })
    child.on('error', error => fail(`could not start (${errorCode(error)})`))
    child.once('exit', (code, signal) => { if (code !== 0) fail(`exited with ${signal ?? `code ${code}`}`) })
    child.once('close', () => { if (!settled) read(true) })
  })
}

/** Returns the number of changed variables. */
function mergeUserEnvironment(env: NodeJS.ProcessEnv, values: Map<string, string>, windows: boolean): number {
  const keyOf = (name: string): string => windows ? name.toUpperCase() : name
  const names = new Map(Object.keys(env).map(name => [keyOf(name), name]))
  let changed = 0
  for (const [probedName, probed] of values) {
    const key = keyOf(probedName)
    if (CONTROLLED_VARIABLE.test(key) || SENSITIVE_VARIABLE.test(key) || SENSITIVE_VALUE.test(probed) || !windows && SHELL_VARIABLES.has(key)) continue
    const name = names.get(key) ?? probedName
    const current = env[name]
    let value = probed
    if (key === 'PATH') value = mergePath(probed, current ?? '', windows)
    else if (current !== undefined && (!windows || WINDOWS_SESSION_VARIABLES.has(key))) continue
    if (value === current) continue
    env[name] = value
    changed++
  }
  return changed
}

function mergePath(probed: string, current: string, windows: boolean): string {
  const delimiter = windows ? ';' : ':'
  const directories = new Map<string, string>()
  for (const directory of [...probed.split(delimiter), ...current.split(delimiter)]) {
    if (!directory) continue
    const key = windows ? directory.replace(/[\\/]+$/, '').toLowerCase() : directory
    if (!directories.has(key)) directories.set(key, directory)
  }
  return [...directories.values()].join(delimiter)
}
