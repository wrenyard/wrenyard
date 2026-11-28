import {
  spawn,
  type ChildProcess,
  type SpawnOptions,
} from 'node:child_process'

export function spawnShellProcess(
  command: string,
  args: string[],
  options: SpawnOptions = {},
): ChildProcess {
  return spawn(command, args, {
    ...options,
    windowsHide: options.windowsHide ?? (process.platform === 'win32' ? true : undefined),
  })
}
