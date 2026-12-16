import type { SpawnOptions } from 'node:child_process'
import { accessSync, constants, statSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import { releaseProcessGate, spawnBatch, type ProcessWork } from '@wrenyard/execution'
import { spawnShellProcess, spawnWindowsGated } from './process.mts'

export function posixGateShell(): string | undefined {
  return process.platform === 'win32' ? undefined : '/bin/sh'
}

function isFile(path: string): boolean {
  try { return statSync(path).isFile() } catch { return false }
}

function isExecutable(path: string): boolean {
  try { accessSync(path, constants.X_OK); return true } catch { return false }
}

function windowsEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const key = Object.keys(env).find(key => key.toLowerCase() === name.toLowerCase())
  return key && env[key]
}

function windowsBash(env: NodeJS.ProcessEnv): string | undefined {
  const override = windowsEnv(env, 'WRENYARD_BASH_BIN')?.trim().replace(/^"(.*)"$/, '$1')
  if (override && win32.isAbsolute(override) && /\.exe$/i.test(override) && isFile(override)) return override

  const local = windowsEnv(env, 'LOCALAPPDATA')
  const roots = [windowsEnv(env, 'ProgramFiles'), windowsEnv(env, 'ProgramFiles(x86)'), windowsEnv(env, 'ProgramW6432'),
    local && win32.join(local, 'Programs')]
  const path = (windowsEnv(env, 'PATH') ?? '').split(';').map(dir => dir.trim().replace(/^"(.*)"$/, '$1'))
  const dirs = [...path, ...roots.filter((root): root is string => !!root).flatMap(root =>
    [win32.join(root, 'Git', 'bin'), win32.join(root, 'Git', 'usr', 'bin')])]
  // WSL's bash.exe has no sibling sh.exe. Skip it during automatic discovery.
  const dir = dirs.find(dir => win32.isAbsolute(dir) && isFile(win32.join(dir, 'bash.exe')) && isFile(win32.join(dir, 'sh.exe')))
  return dir && win32.join(dir, 'bash.exe')
}

export function resolveCommandShell(env: NodeJS.ProcessEnv, preferBash: boolean, platform: NodeJS.Platform = process.platform) {
  if (platform !== 'win32') {
    const bash = posix.join('/bin', 'bash')
    return { file: preferBash && isExecutable(bash) ? bash : '/bin/sh', kind: 'posix' } as const
  }
  const bash = windowsBash(env)
  if (bash) return { file: bash, kind: 'bash' } as const
  const root = windowsEnv(env, 'SystemRoot')
  const comspec = windowsEnv(env, 'ComSpec')?.trim().replace(/^"(.*)"$/, '$1')
  return { file: comspec || (root ? win32.join(root, 'System32', 'cmd.exe') : 'cmd.exe'), kind: 'cmd' } as const
}

/** Spawn a command string in the selected shell, optionally held behind a start gate. */
export function spawnCommand(command: string, options: {
  cwd: string; env: NodeJS.ProcessEnv; preferBash?: boolean; gated?: boolean; work?: ProcessWork; beforeFallback?: () => void
}) {
  const { cwd, env, preferBash = false, gated = false, work, beforeFallback } = options
  const shell = resolveCommandShell(env, preferBash)
  const opts = { cwd, env, detached: process.platform !== 'win32' } as const
  if (shell.kind === 'cmd') {
    // /s removes the outer quotes, leaving the command text for cmd.exe to interpret.
    const args = ['/d', '/s', '/v:off', '/c', `"${command}"`]
    const launch: SpawnOptions = { ...opts, argv0: `"${shell.file}"`, windowsVerbatimArguments: true, windowsHide: true,
      stdio: [gated ? 'pipe' : 'ignore', 'pipe', 'pipe'] }
    if (gated) return spawnWindowsGated(shell.file, args, launch, { work, beforeFallback })
    return { child: work ? spawnBatch(shell.file, args, launch, work) : spawnShellProcess(shell.file, args, launch), gated: false, release: () => {} }
  }
  const launch: SpawnOptions = { ...opts, windowsHide: true, stdio: [gated ? 'pipe' : 'ignore', 'pipe', 'pipe'] }
  if (!gated) {
    const args = ['-c', command]
    return { child: work ? spawnBatch(shell.file, args, launch, work) : spawnShellProcess(shell.file, args, launch), gated: false, release: () => {} }
  }
  if (shell.kind === 'bash') return spawnWindowsGated(shell.file, ['-c', command], launch, { work, beforeFallback })
  const sh = posixGateShell()!
  const gate = 'IFS= read -r ready && [ "$ready" = start ] && exec "$@" </dev/null'
  const child = spawnShellProcess(sh, ['-c', gate, sh, shell.file, '-c', command], { ...opts, stdio: ['pipe', 'pipe', 'pipe'] })
  return { child, gated: true, release: () => releaseProcessGate(child, work) }
}
