/**
 * Cross-platform launch of an ACP agent executable.
 *
 * `spawn` on Windows cannot run `.cmd` / `.bat` shims directly and would route
 * their arguments through `cmd.exe` quoting; those go through an explicit
 * `cmd.exe /d /s /c` invocation with verbatim arguments. POSIX launches get
 * their own process group so the whole tree can be torn down on cancel.
 */
import { spawn, type ChildProcess } from 'node:child_process'
import { win32 } from 'node:path'
import type { Readable, Writable } from 'node:stream'

export interface LaunchSpec {
  readonly command: string
  readonly args: readonly string[]
  readonly cwd: string
  readonly env: NodeJS.ProcessEnv
}

export interface LaunchedProcess {
  readonly pid: number | undefined
  /** POSIX process group id when the child leads its own group; `undefined` on Windows. */
  readonly pgid: number | undefined
  readonly stdin: Writable
  readonly stdout: Readable
  readonly stderr: Readable
  /** The underlying process, for callers that register its identity. */
  readonly child: ChildProcess
  readonly exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
  kill(signal?: NodeJS.Signals): void
}

/** Quote one argument for `cmd.exe` and the underlying program, following the rules Node uses for `cmd` shims. */
export function quoteWindowsArg(arg: string): string {
  if (!arg || /[\s"^&|<>()%!]/.test(arg)) {
    const escaped = arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')
    return `"${escaped}"`
  }
  return arg
}

function comspec(env: NodeJS.ProcessEnv): string {
  const find = (name: string) => {
    const key = Object.keys(env).find(item => item.toLowerCase() === name)
    return key ? env[key] : undefined
  }
  const value = find('comspec')?.trim()
  if (value) return value.replace(/^"(.*)"$/, '$1')
  const root = find('systemroot')
  return root ? win32.join(root, 'System32', 'cmd.exe') : 'cmd.exe'
}

/**
 * The real executable and argv to spawn. On Windows a `.cmd` / `.bat` shim
 * becomes `cmd.exe /d /s /c "<shim> <args>"` with verbatim quoting so no
 * argument reaches the shell unquoted; every other command spawns directly.
 */
export function launchCommand(spec: LaunchSpec, platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = spec.env): { file: string; args: string[]; verbatim: boolean } {
  if (platform !== 'win32' || !/\.(cmd|bat)$/i.test(spec.command)) {
    return { file: spec.command, args: [...spec.args], verbatim: false }
  }
  const line = [spec.command, ...spec.args].map(quoteWindowsArg).join(' ')
  return { file: comspec(env), args: ['/d', '/s', '/c', `"${line}"`], verbatim: true }
}

/** Spawn the agent with stdio pipes. stdin carries JSON-RPC; stderr is drained by the caller for diagnostics. */
export function spawnAcpProcess(spec: LaunchSpec): LaunchedProcess {
  const { file, args, verbatim } = launchCommand(spec)
  const detached = process.platform !== 'win32'
  const child = spawn(file, args, {
    cwd: spec.cwd, env: spec.env, detached, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'],
    ...(verbatim ? { argv0: `"${file}"`, windowsVerbatimArguments: true } : {}),
  })
  // A child that exits before the next write must not crash the daemon on EPIPE.
  child.stdin?.on('error', () => {})
  child.stderr?.on('error', () => {})
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  return {
    pid: child.pid, pgid: detached && child.pid !== undefined ? child.pid : undefined,
    stdin: child.stdin, stdout: child.stdout, stderr: child.stderr, child, exit,
    kill: signal => { try { child.kill(signal) } catch { /* already gone */ } },
  }
}

/** Text the agent wrote to stderr, bounded so a chatty agent cannot grow memory without limit. */
export class StderrTail {
  private readonly chunks: Buffer[] = []
  private bytes = 0
  constructor(private readonly limit = 16 * 1024) {}
  push(chunk: Buffer): void {
    this.chunks.push(chunk)
    this.bytes += chunk.length
    while (this.bytes > this.limit && this.chunks.length > 1) this.bytes -= this.chunks.shift()!.length
  }
  text(): string { return Buffer.concat(this.chunks).toString('utf8') }
}
