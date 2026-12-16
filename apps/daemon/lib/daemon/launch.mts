import { existsSync } from 'node:fs'
import { join } from 'node:path'

export function bundledNodePath(suiteRoot: string): string {
  return join(suiteRoot, 'runtime', process.platform === 'win32' ? 'node.exe' : 'node')
}

export interface PackagedDaemonLaunch {
  command: string
  args: string[]
  cwd: string
}

/**
 * The one way an installed suite starts its daemon: the suite's bundled Node
 * runs the daemon bundle in the foreground. A lightweight suite without a
 * bundled runtime uses the Node running the CLI.
 */
export function packagedDaemonLaunch(suiteRoot: string, configPath: string): PackagedDaemonLaunch {
  const bundled = bundledNodePath(suiteRoot)
  const node = existsSync(bundled) ? bundled : process.execPath
  return {
    command: node,
    args: [join(suiteRoot, 'daemon', 'daemon.mjs'), 'run', '--config', configPath],
    cwd: suiteRoot,
  }
}
