import { readFileSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

const PI_PACKAGES = ['@earendil-works/pi-coding-agent', '@mariozechner/pi-coding-agent']

/** Resolve the JS entry behind the bundled or npm Windows launcher, keeping Pi arguments out of cmd.exe. */
export function piLaunchCommand(executable: string, args: string[], platform: NodeJS.Platform = process.platform) {
  if (platform !== 'win32') return { command: executable, args }
  if (/\.[cm]?js$/i.test(executable)) return { command: process.execPath, args: [executable, ...args] }
  if (!/\.(cmd|bat)$/i.test(executable)) return { command: executable, args }

  const dir = dirname(executable)
  const modules = [join(dir, 'node_modules'), join(dir, '..', 'runtime', 'node_modules')]
  if (basename(dir) === '.bin') modules.push(dirname(dir))
  for (const root of modules) for (const name of PI_PACKAGES) {
    const pkg = join(root, name)
    try {
      const { bin } = JSON.parse(readFileSync(join(pkg, 'package.json'), 'utf8'))
      const entry = typeof bin === 'string' ? bin : bin?.pi
      if (typeof entry !== 'string') continue
      const script = join(pkg, entry)
      if (statSync(script).isFile()) return { command: process.execPath, args: [script, ...args] }
    } catch { /* This installation layout is absent or incomplete. */ }
  }
  throw new Error('Cannot resolve the Pi entry behind its Windows launcher. Set WRENYARD_PI_BIN to the Pi JavaScript entry or a native executable.')
}
