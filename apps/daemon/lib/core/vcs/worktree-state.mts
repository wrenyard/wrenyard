import { existsSync, readFileSync, statSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, lstat, readdir, stat, unlink } from 'node:fs/promises'
import { GitCommandError } from '../project/git-failure.mts'
import { TicketError } from '../ticket/types.mts'
import { isMissing, readOptionalText } from '../workspace/file-io.mts'
import { basename, join, resolve } from 'node:path'

const run = promisify(execFile)
const PROCESS_PROBE_TIMEOUT_MS = 5_000
const PROCESS_PROBE_MAX_BUFFER = 16 * 1024 * 1024
const WINDOWS_PROCESS_PROBE_SCRIPT =
  'Get-CimInstance Win32_Process | Select-Object Name,CommandLine | ConvertTo-Json -Compress'

const GIT_EXECUTABLE_RE = /^(?:git|git-[\w-]+)(?:\.exe)?$/i
const POSIX_PROCESS_STATE_RE = /^[A-Za-z?][A-Za-z0-9+<>=_*-]*$/

const GIT_GLOBAL_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--super-prefix',
  '--config-env',
  '--attr-source',
])

const GIT_GLOBAL_FLAG_OPTIONS = new Set([
  '-p',
  '-P',
  '--paginate',
  '--no-pager',
  '--bare',
  '--no-replace-objects',
  '--no-lazy-fetch',
  '--no-optional-locks',
  '--no-advice',
  '--literal-pathspecs',
  '--glob-pathspecs',
  '--noglob-pathspecs',
  '--icase-pathspecs',
])

const GIT_GLOBAL_PREFIX_OPTION_RE =
  /^--(?:git-dir|work-tree|namespace|super-prefix|config-env|exec-path|attr-source)=.+$/

const FSMONITOR_FLAG_OPTIONS = new Set([
  '--detach',
  '--no-detach',
  '--no-ipc-threads',
  '--no-start-timeout',
])

const FSMONITOR_VALUE_OPTIONS = new Set([
  '--ipc-threads',
  '--start-timeout',
])

const FSMONITOR_PREFIX_OPTION_RE = /^--(?:ipc-threads|start-timeout)=.+$/

export type ProcessPlatform = 'posix' | 'windows'

export interface ProcessEntry {
  readonly name?: string
  readonly command?: string
  readonly state?: string
  readonly platform?: ProcessPlatform
}

export interface IdleGitProbeOptions {
  readonly platform?: NodeJS.Platform
  readonly runCommand?: (
    file: string,
    args: readonly string[],
    options: {
      readonly encoding: 'utf8'
      readonly windowsHide: boolean
      readonly timeout: number
      readonly maxBuffer: number
    },
  ) => Promise<{ readonly stdout: string }>
}

function isWhitespaceChar(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\v'
}

function isAsciiLetter(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isAsciiDigit(ch: string): boolean {
  const code = ch.charCodeAt(0)
  return code >= 48 && code <= 57
}

function hasWindowsPathPrefix(value: string): boolean {
  return (
    (value.length >= 3 && isAsciiLetter(value[0]) && value[1] === ':' && (value[2] === '\\' || value[2] === '/')) ||
    value.startsWith('\\\\')
  )
}

function hasPosixPathPrefix(value: string): boolean {
  return (
    value.startsWith('/') ||
    value.startsWith('./') ||
    value.startsWith('../') ||
    value.startsWith('~/')
  )
}

function isBracketedName(executable: string): boolean {
  return (
    (executable.startsWith('(') && executable.endsWith(')')) ||
    (executable.startsWith('[') && executable.endsWith(']'))
  )
}

function executableBasename(executable: string): string {
  const unbracketed = isBracketedName(executable) ? executable.slice(1, -1) : executable
  const lastSep = Math.max(unbracketed.lastIndexOf('/'), unbracketed.lastIndexOf('\\'))
  return (lastSep >= 0 ? unbracketed.slice(lastSep + 1) : unbracketed).toLowerCase()
}

function isGitExecutableName(name: string): boolean {
  return GIT_EXECUTABLE_RE.test(executableBasename(name))
}

function isGitMainExecutable(name: string): boolean {
  if (isBracketedName(name)) return false
  const base = executableBasename(name)
  return base === 'git' || base === 'git.exe'
}

function isFsmonitorDaemonExecutable(name: string): boolean {
  if (isBracketedName(name)) return false
  const base = executableBasename(name)
  return base === 'git-fsmonitor--daemon' || base === 'git-fsmonitor--daemon.exe'
}

function isFsmonitorDaemonProcessName(name: string): boolean {
  if (isFsmonitorDaemonExecutable(name)) return true
  if (isBracketedName(name)) return false
  // Linux kernel comm truncates process names to 15 bytes (TASK_COMM_LEN - 1).
  return executableBasename(name) === 'git-fsmonitor--'
}

function resolveProcessPlatform(entry: ProcessEntry, trimmedCommand?: string): ProcessPlatform {
  if (entry.platform) return entry.platform
  const name = entry.name?.trim()
  if (name && name.toLowerCase().endsWith('.exe')) return 'windows'
  if (trimmedCommand) {
    if (hasWindowsPathPrefix(trimmedCommand)) return 'windows'
    if (trimmedCommand.startsWith('"') && hasWindowsPathPrefix(trimmedCommand.slice(1))) return 'windows'
  }
  return 'posix'
}

/**
 * POSIX `ps -o args=` joins raw argv entries with single spaces without shell quoting.
 * Split strictly on single spaces and fail closed on consecutive or non-space whitespace,
 * which indicates an empty or whitespace-containing argument that cannot be disambiguated.
 */
function tokenizePosixArgs(input: string): string[] | undefined {
  if (!input) return []
  if (input[0] !== ' ') return undefined
  const tokens: string[] = []
  let i = 1
  while (i < input.length) {
    if (isWhitespaceChar(input[i])) return undefined
    const start = i
    while (i < input.length && !isWhitespaceChar(input[i])) i++
    tokens.push(input.slice(start, i))
    if (i < input.length) {
      if (input[i] !== ' ') return undefined
      i++
      if (i >= input.length) return undefined
    }
  }
  return tokens
}

/**
 * Windows Win32_Process.CommandLine only treats double quotes as delimiters; single quotes
 * are literal characters. Fail closed on unclosed quotes, backslash-escaped quotes, or
 * doubled quotes inside quoted segments so ambiguous quoting never skips an active command.
 */
function tokenizeWindowsArgs(input: string): string[] | undefined {
  const tokens: string[] = []
  let current = ''
  let inToken = false
  let inQuote = false
  for (let i = 0; i < input.length; i++) {
    const ch = input[i]
    if (ch === '\\') {
      let slashes = 1
      while (i + slashes < input.length && input[i + slashes] === '\\') slashes++
      if (i + slashes < input.length && input[i + slashes] === '"') {
        if (slashes % 2 === 1) return undefined
        current += '\\'.repeat(slashes / 2)
        inToken = true
        i += slashes - 1
        continue
      }
      current += '\\'.repeat(slashes)
      inToken = true
      i += slashes - 1
      continue
    }
    if (ch === '"') {
      if (inQuote && input[i + 1] === '"') return undefined
      inQuote = !inQuote
      inToken = true
      continue
    }
    if (!inQuote && isWhitespaceChar(ch)) {
      if (inToken) {
        tokens.push(current)
        current = ''
        inToken = false
      }
      continue
    }
    current += ch
    inToken = true
  }
  if (inQuote) return undefined
  if (inToken) tokens.push(current)
  return tokens
}

function matchPathPrefix(trimmed: string, processName: string, platform: ProcessPlatform): string | undefined {
  if (trimmed.length < processName.length) return undefined
  if (trimmed.length > processName.length && !isWhitespaceChar(trimmed[processName.length])) return undefined
  const prefix = trimmed.slice(0, processName.length)
  if (prefix === processName) return prefix
  if (platform === 'windows' && hasWindowsPathPrefix(processName) && prefix.toLowerCase() === processName.toLowerCase()) {
    return prefix
  }
  return undefined
}

function extractUnquotedSpacedExecutable(
  trimmed: string,
  firstSpace: number,
  platform: ProcessPlatform,
  processName?: string,
): { executable: string; rest: string } | undefined {
  const windowsPrefix = platform === 'windows' && hasWindowsPathPrefix(trimmed)
  const allowGitSuffixScan = !processName || isGitExecutableName(processName)
  let i = firstSpace
  while (i < trimmed.length) {
    while (i < trimmed.length && isWhitespaceChar(trimmed[i])) i++
    if (i >= trimmed.length) break
    const segStart = i
    while (i < trimmed.length && !isWhitespaceChar(trimmed[i])) i++
    const seg = trimmed.slice(segStart, i)
    if (
      seg.startsWith('-') ||
      seg.includes('"') ||
      seg.includes("'") ||
      hasWindowsPathPrefix(seg) ||
      (!windowsPrefix && hasPosixPathPrefix(seg))
    ) {
      break
    }
    if (windowsPrefix && seg.length >= 4 && seg.slice(-4).toLowerCase() === '.exe') {
      return { executable: trimmed.slice(0, i), rest: trimmed.slice(i) }
    }
    if (
      allowGitSuffixScan &&
      (seg.includes('/') || (platform === 'windows' && seg.includes('\\'))) &&
      isGitExecutableName(seg)
    ) {
      return { executable: trimmed.slice(0, i), rest: trimmed.slice(i) }
    }
  }
  return undefined
}

function extractExecutable(
  trimmed: string,
  platform: ProcessPlatform,
  processName?: string,
): { executable: string; rest: string } | undefined {
  if (platform === 'windows' && trimmed[0] === '"') {
    const end = trimmed.indexOf('"', 1)
    if (end === -1) return undefined
    if (end + 1 < trimmed.length && !isWhitespaceChar(trimmed[end + 1])) return undefined
    const executable = trimmed.slice(1, end)
    if (!executable) return undefined
    return { executable, rest: trimmed.slice(end + 1) }
  }

  if (trimmed[0] === '"' || trimmed[0] === "'") {
    return undefined
  }

  if (processName && (processName.includes('/') || (platform === 'windows' && processName.includes('\\')))) {
    const matchedPrefix = matchPathPrefix(trimmed, processName, platform)
    if (matchedPrefix !== undefined) {
      return { executable: matchedPrefix, rest: trimmed.slice(matchedPrefix.length) }
    }
  }

  let firstSpace = 0
  while (firstSpace < trimmed.length && !isWhitespaceChar(trimmed[firstSpace])) firstSpace++
  const firstToken = trimmed.slice(0, firstSpace)
  const firstRest = trimmed.slice(firstSpace)
  if (firstToken.includes('"') || firstToken.includes("'")) return undefined

  if (isGitExecutableName(firstToken)) {
    return { executable: firstToken, rest: firstRest }
  }

  const hasPathPrefix = platform === 'windows' ? hasWindowsPathPrefix(trimmed) : hasPosixPathPrefix(trimmed)
  if (firstSpace < trimmed.length && hasPathPrefix) {
    const spaced = extractUnquotedSpacedExecutable(trimmed, firstSpace, platform, processName)
    if (spaced) return spaced
  }

  return { executable: firstToken, rest: firstRest }
}

function rawCommandLooksLikeGit(command: string): boolean {
  const unquotedStart = command.startsWith('"') || command.startsWith("'") ? command.slice(1) : command
  let i = 0
  while (i < unquotedStart.length) {
    while (i < unquotedStart.length && isWhitespaceChar(unquotedStart[i])) i++
    if (i >= unquotedStart.length) break
    const start = i
    while (i < unquotedStart.length && !isWhitespaceChar(unquotedStart[i])) i++
    const token = unquotedStart.slice(start, i).replaceAll('"', '').replaceAll("'", '')
    if (!token) continue
    if (start > 0 && token.startsWith('-')) break
    if (isGitExecutableName(token)) return true
    if (start === 0 && !hasWindowsPathPrefix(token) && !hasPosixPathPrefix(token)) return false
  }
  return false
}

function findGitSubcommand(args: readonly string[]): { subcommand: string; index: number } | undefined {
  let index = 0
  while (index < args.length) {
    const token = args[index]
    if (GIT_GLOBAL_VALUE_OPTIONS.has(token)) {
      if (index + 1 >= args.length || !args[index + 1]) return undefined
      index += 2
      continue
    }
    if ((token.startsWith('-C') || token.startsWith('-c')) && token.length > 2) {
      index += 1
      continue
    }
    if (GIT_GLOBAL_FLAG_OPTIONS.has(token) || GIT_GLOBAL_PREFIX_OPTION_RE.test(token)) {
      index += 1
      continue
    }
    return { subcommand: token, index }
  }
  return undefined
}

function isFsmonitorDaemonRunArgs(args: readonly string[]): boolean {
  let action: string | undefined
  let afterDoubleDash = false
  for (let i = 0; i < args.length; i++) {
    const token = args[i]
    if (!afterDoubleDash) {
      if (token === '--') {
        afterDoubleDash = true
        continue
      }
      if (FSMONITOR_FLAG_OPTIONS.has(token) || FSMONITOR_PREFIX_OPTION_RE.test(token)) {
        continue
      }
      if (FSMONITOR_VALUE_OPTIONS.has(token)) {
        if (i + 1 >= args.length || !args[i + 1]) return false
        i += 1
        continue
      }
      if (token.startsWith('-')) return false
    }
    if (action !== undefined) return false
    action = token
  }
  return action === 'run'
}

function isResidentFsmonitorDaemon(name: string, executable: string, args: readonly string[]): boolean {
  if (isFsmonitorDaemonExecutable(executable) && isFsmonitorDaemonProcessName(name)) {
    return isFsmonitorDaemonRunArgs(args)
  }
  if (isGitMainExecutable(executable) && isGitMainExecutable(name)) {
    const found = findGitSubcommand(args)
    if (!found || found.subcommand !== 'fsmonitor--daemon') return false
    return isFsmonitorDaemonRunArgs(args.slice(found.index + 1))
  }
  return false
}

function isZombieProcessState(state?: string): boolean {
  const trimmed = state?.trim()
  if (!trimmed) return false
  // POSIX/BSD/Linux report 'Z' for zombies and Linux reports 'X' for dead processes.
  return trimmed[0] === 'Z' || trimmed[0] === 'X'
}

function isParenthesizedGitPlaceholder(value: string): boolean {
  if (!value.startsWith('(') || !value.endsWith(')') || value.length <= 2) return false
  for (let i = 1; i < value.length - 1; i++) {
    const ch = value[i]
    if (ch === '/' || ch === '\\' || isWhitespaceChar(ch)) return false
  }
  return isGitExecutableName(value)
}

function isDefunctPlaceholder(name: string, command: string): boolean {
  const lower = command.toLowerCase()
  if (lower === '<defunct>') return true
  const base = executableBasename(name)
  return lower === `[${base}] <defunct>` || lower === `(${base}) <defunct>` || lower === `${base} <defunct>`
}

/**
 * macOS/BSD `ps` prints bare `(git)` when a process has exited and its executable path/argv can no
 * longer be read. Only ignore bare exited placeholders, never non-zombie commands with arguments or
 * a live comm name (such as `name: 'git', command: '(git) fsmonitor--daemon run'`).
 */
function isExitedPosixGitPlaceholder(name: string | undefined, command: string | undefined): boolean {
  if (name && command) {
    return isParenthesizedGitPlaceholder(name) && (command === name || isDefunctPlaceholder(name, command))
  }
  if (name) return isParenthesizedGitPlaceholder(name)
  if (command) return isParenthesizedGitPlaceholder(command)
  return false
}

export function isActiveGitProcess(entry: ProcessEntry): boolean {
  const name = entry.name?.trim()
  const command = entry.command?.trim()
  const platform = resolveProcessPlatform(entry, command)
  if (platform === 'posix') {
    if (isZombieProcessState(entry.state)) return false
    if (isExitedPosixGitPlaceholder(name, command)) return false
  }
  const nameIsGit = name ? isGitExecutableName(name) : false

  if (!command) {
    return !name || nameIsGit
  }

  const extracted = extractExecutable(command, platform, name)
  if (!extracted) {
    return !name || nameIsGit || rawCommandLooksLikeGit(command)
  }

  const cmdIsGit = isGitExecutableName(extracted.executable)
  if (!nameIsGit && !cmdIsGit) return false

  if (!name) return true

  const args = platform === 'windows' ? tokenizeWindowsArgs(extracted.rest) : tokenizePosixArgs(extracted.rest)
  if (!args) return true

  return !isResidentFsmonitorDaemon(name, extracted.executable, args)
}

export function parseWindowsProcessTable(stdout: string): ProcessEntry[] | undefined {
  const trimmed = stdout.trim()
  if (!trimmed) return undefined
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return undefined
  }
  if (!parsed || typeof parsed !== 'object') return undefined
  const rows = Array.isArray(parsed) ? parsed : [parsed]
  if (rows.length === 0) return undefined
  const entries: ProcessEntry[] = []
  for (const row of rows) {
    if (!row || typeof row !== 'object' || Array.isArray(row)) return undefined
    const record = row as { Name?: unknown; CommandLine?: unknown }
    if (!Object.hasOwn(record, 'Name') || !Object.hasOwn(record, 'CommandLine')) return undefined
    if (typeof record.Name !== 'string' || !record.Name.trim()) return undefined
    if (record.CommandLine !== null && typeof record.CommandLine !== 'string') {
      return undefined
    }
    const name = record.Name.trim()
    const command = typeof record.CommandLine === 'string' && record.CommandLine.trim()
      ? record.CommandLine.trim()
      : undefined
    entries.push({ name, ...(command ? { command } : {}), platform: 'windows' })
  }
  return entries.length > 0 ? entries : undefined
}

interface PosixPidRow {
  readonly state: string
  readonly value?: string
}

function parsePosixPidColumn(stdout: string, requireValue: boolean): Map<number, PosixPidRow> | undefined {
  const map = new Map<number, PosixPidRow>()
  const lines = stdout.split(/\r?\n/u)
  for (const line of lines) {
    let i = 0
    while (i < line.length && isWhitespaceChar(line[i])) i++
    if (i >= line.length) continue
    const pidStart = i
    while (i < line.length && isAsciiDigit(line[i])) i++
    if (i === pidStart) return undefined
    if (i < line.length && !isWhitespaceChar(line[i])) return undefined
    const pid = Number(line.slice(pidStart, i))
    if (!Number.isSafeInteger(pid) || map.has(pid)) return undefined
    while (i < line.length && isWhitespaceChar(line[i])) i++
    const stateStart = i
    while (i < line.length && !isWhitespaceChar(line[i])) i++
    const state = line.slice(stateStart, i)
    if (!state || !POSIX_PROCESS_STATE_RE.test(state)) return undefined
    while (i < line.length && isWhitespaceChar(line[i])) i++
    const value = line.slice(i).trim()
    if (requireValue && !value) return undefined
    map.set(pid, { state, ...(value ? { value } : {}) })
  }
  return map.size > 0 ? map : undefined
}

export function parsePosixProcessTable(commStdout: string, argsStdout: string): ProcessEntry[] | undefined {
  const commMap = parsePosixPidColumn(commStdout, true)
  const argsMap = parsePosixPidColumn(argsStdout, false)
  if (!commMap || !argsMap) return undefined
  const pids = new Set<number>([...commMap.keys(), ...argsMap.keys()])
  const entries: ProcessEntry[] = []
  for (const pid of pids) {
    const commRow = commMap.get(pid)
    const argsRow = argsMap.get(pid)
    const name = commRow?.value
    const command = argsRow?.value
    const state = isZombieProcessState(commRow?.state)
      ? commRow?.state
      : isZombieProcessState(argsRow?.state)
        ? argsRow?.state
        : commRow?.state ?? argsRow?.state
    if (!name && !command && !isZombieProcessState(state)) return undefined
    entries.push({
      ...(name ? { name } : {}),
      ...(command ? { command } : {}),
      ...(state ? { state } : {}),
      platform: 'posix',
    })
  }
  return entries.length > 0 ? entries : undefined
}

/** Only probe the process table when there is state to repair. Fail closed on an unavailable probe. */
export async function requireIdleGit(options: IdleGitProbeOptions = {}): Promise<void> {
  const platform = options.platform ?? process.platform
  const runCommand = options.runCommand ?? ((file, args, execOptions) => run(file, args, execOptions))
  const windows = platform === 'win32'
  const execOptions = {
    encoding: 'utf8' as const,
    windowsHide: true,
    timeout: PROCESS_PROBE_TIMEOUT_MS,
    maxBuffer: PROCESS_PROBE_MAX_BUFFER,
  }
  const processes = windows
    ? await runCommand(
      'powershell.exe',
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINDOWS_PROCESS_PROBE_SCRIPT],
      execOptions,
    )
      .then(result => (typeof result?.stdout === 'string' ? parseWindowsProcessTable(result.stdout) : undefined))
      .catch(() => undefined)
    : await Promise.all([
      runCommand('ps', ['-A', '-ww', '-o', 'pid=,stat=,comm='], execOptions),
      runCommand('ps', ['-A', '-ww', '-o', 'pid=,stat=,args='], execOptions),
    ])
      .then(([comm, args]) => (typeof comm?.stdout === 'string' && typeof args?.stdout === 'string'
        ? parsePosixProcessTable(comm.stdout, args.stdout)
        : undefined))
      .catch(() => undefined)
  if (!processes || processes.some(isActiveGitProcess)) {
    throw new TicketError('worktree_busy', 'Cannot confirm that Git is idle. Worktree recovery deferred.')
  }
}

/** Never follow a lock symlink, or unlink a replacement created during the process probe. */
export async function checkGitLocks(dir: string, checkOperation = false, options?: IdleGitProbeOptions): Promise<void> {
  const names = await readdir(dir)
  const locks = names.filter(name => name.endsWith('.lock'))
  const operating = checkOperation && names.some(name => ['rebase-merge', 'rebase-apply', 'MERGE_HEAD'].includes(name))
  if (!locks.length && !operating) return
  const entries = await Promise.all(locks.map(async name => {
    const path = join(dir, name)
    const info = await lstat(path).catch(error => { if (!isMissing(error)) throw error })
    if (!info) return
    if (!info.isFile() || Date.now() - info.mtimeMs < 120_000) throw new GitCommandError('preflight', 'A Git lock is already held.')
    return { path, info }
  }))
  await requireIdleGit(options)
  for (const entry of entries) {
    if (!entry) continue
    const { path, info } = entry
    const latest = await lstat(path).catch(error => { if (!isMissing(error)) throw error })
    if (!latest) continue
    if (info.ino !== latest.ino || info.dev !== latest.dev || info.ctimeMs !== latest.ctimeMs || info.mtimeMs !== latest.mtimeMs) {
      throw new TicketError('worktree_busy', 'The Git lock changed during preflight.')
    }
    await unlink(path).catch(error => { if (!isMissing(error)) throw error })
    console.info('Removed a stale Git lock', basename(path))
  }
}

const operationMarks = ['index.lock', 'rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer']

/** Git uses a directory in a primary checkout and a pointer file in a linked worktree. */
export function gitOperationInProgress(workspace: string): boolean {
  const dotGit = join(workspace, '.git')
  let gitDir = dotGit
  if (statSync(dotGit, { throwIfNoEntry: false })?.isFile()) {
    const target = readFileSync(dotGit, 'utf8').match(/^gitdir:\s*(.+?)\s*$/m)?.[1]
    if (!target) return false
    gitDir = resolve(workspace, target)
  }
  return operationMarks.some(mark => existsSync(join(gitDir, mark)))
}

export async function gitOperationInProgressAsync(workspace: string): Promise<boolean> {
  const dotGit = join(workspace, '.git')
  const entry = await stat(dotGit).catch(error => { if (!isMissing(error)) throw error })
  if (!entry) return false
  let gitDir = dotGit
  if (entry.isFile()) {
    const target = (await readOptionalText(dotGit))?.match(/^gitdir:\s*(.+?)\s*$/m)?.[1]
    if (!target) return false
    gitDir = resolve(workspace, target)
  }
  return (await Promise.all(operationMarks.map(mark => access(join(gitDir, mark)).then(() => true, () => false)))).some(Boolean)
}
