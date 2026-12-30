import { execFileSync } from 'node:child_process'
import { accessSync, constants, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { resolveBundledPiExecutable } from '@wrenyard/daemon/daemon/execution'
import { packagedDaemonLaunch, type PackagedDaemonLaunch } from '@wrenyard/daemon/daemon/launch'
import { bundledSuiteRoot, runningFromBundle } from '@wrenyard/daemon/layout/suite-root'
import { resolveWrenyardLogsDir, resolveWrenyardStateRoot } from '@wrenyard/paths'
import { resolveDaemonLockPath, stopDaemonAt } from './daemon-supervisor.mts'

const label = 'com.wrenyard.daemon'
const unit = 'wrenyard.service'
const marker = 'Managed by wrenyard daemon install'
const windowsLauncherFile = 'daemon-service-launcher.js'

type Launch = PackagedDaemonLaunch & { env: Record<string, string> }

export async function serviceLaunch(configPath: string): Promise<Launch> {
  // Run the daemon directly so the service manager signals the process that drains work.
  const launch = runningFromBundle ? packagedDaemonLaunch(bundledSuiteRoot, configPath) : {
    command: process.execPath,
    args: ['--import', 'tsx', join(bundledSuiteRoot, 'apps/daemon/lib/main.mts'), 'run', '--config', configPath],
    cwd: bundledSuiteRoot,
  }
  const pi = await resolveBundledPiExecutable({ execPath: launch.command })
  const dirs = new Set([dirname(launch.command), ...(process.env.PATH ?? '').split(delimiter).filter(isAbsolute)])
  if (pi.source !== 'path') dirs.add(dirname(pi.executable))
  const git = process.platform === 'win32' ? 'git.exe' : 'git'
  const gitFound = [...dirs].some(dir => {
    const path = join(dir, git)
    try {
      accessSync(path, constants.X_OK)
      return statSync(path).isFile()
    } catch { return false }
  })
  if (!gitFound) throw new Error('Git was not found on PATH. Install Git before installing the daemon.')

  const env: Record<string, string> = { PATH: [...dirs].join(delimiter) }
  if (pi.source !== 'path') env.WRENYARD_PI_BIN = pi.executable
  if (process.env.WRENYARD_STATE_HOME?.trim()) env.WRENYARD_STATE_HOME = resolve(process.env.WRENYARD_STATE_HOME.trim())
  if (process.env.WRENYARD_IPC_PATH) env.WRENYARD_IPC_PATH = process.env.WRENYARD_IPC_PATH
  if ([launch.cwd, ...Object.values(env), ...launch.args].some(value => /[\r\n]/u.test(value))) {
    throw new Error('Service paths must not contain line breaks.')
  }
  return { ...launch, env }
}

function xml(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
}

function launchAgent(launch: Launch, logs: string): string {
  const string = (value: string) => `<string>${xml(value)}</string>`
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<!-- ${marker} -->
<plist version="1.0">
<dict>
  <key>Label</key>${string(label)}
  <key>ProgramArguments</key><array>${[launch.command, ...launch.args].map(string).join('')}</array>
  <key>WorkingDirectory</key>${string(launch.cwd)}
  <key>EnvironmentVariables</key><dict>${Object.entries(launch.env).map(([key, value]) => `<key>${key}</key>${string(value)}`).join('')}</dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ExitTimeOut</key><integer>0</integer>
  <key>StandardOutPath</key>${string(join(logs, 'daemon.stdout.log'))}
  <key>StandardErrorPath</key>${string(join(logs, 'daemon.stderr.log'))}
</dict>
</plist>
`
}

function systemdUnit(launch: Launch): string {
  const quote = (value: string) => JSON.stringify(value.replaceAll('%', '%%'))
  const argv = [launch.command, ...launch.args].map(quote)
  return `# ${marker}
[Unit]
Description=Wrenyard daemon

[Service]
WorkingDirectory=${launch.cwd.replaceAll('%', '%%')}
${Object.entries(launch.env).map(([key, value]) => `Environment=${quote(`${key}=${value}`)}`).join('\n')}
ExecStart=:${argv.join(' ')}
Restart=on-failure
RestartSec=5
KillMode=mixed
TimeoutStopSec=infinity

[Install]
WantedBy=default.target
`
}

function psLiteral(value: string): string {
  return `'${value.replace(/['‘’‚‛]/gu, "'$&")}'`
}

function jsAsciiLiteral(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`)
}

function quoteWindowsArg(value: string): string {
  if (value.length > 0 && !/[\s"]/u.test(value)) return value
  return `"${value.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`
}

function windowsLauncherPath(): string {
  return join(resolveWrenyardStateRoot(), windowsLauncherFile)
}

function windowsLauncherScript(launch: Launch): string {
  const envLines = Object.entries(launch.env).map(([key, value]) => `env(${jsAsciiLiteral(key)}) = ${jsAsciiLiteral(value)};`)
  const commandLine = [launch.command, ...launch.args].map(quoteWindowsArg).join(' ')
  return [
    `// ${marker}`,
    "var shell = new ActiveXObject('WScript.Shell');",
    "var env = shell.Environment('Process');",
    ...envLines,
    `shell.CurrentDirectory = ${jsAsciiLiteral(launch.cwd)};`,
    `var exitCode = shell.Run(${jsAsciiLiteral(commandLine)}, 0, true);`,
    'WScript.Quit(exitCode);',
    '',
  ].join('\n')
}

const taskContext = `$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent()
$name = 'Wrenyard Daemon ' + $user.User.Value`

function registerTask(launch: Launch, ipcPath: string, launcherPath: string): string {
  // Run through the GUI-subsystem Windows Script Host so Task Scheduler never flashes a console window.
  const args = `//B //NoLogo //E:JScript "${launcherPath}"`
  const target = JSON.stringify({ ipcPath, lockPath: resolveDaemonLockPath() })
  return `${taskContext}
$wscript = if ($env:SystemRoot) { Join-Path $env:SystemRoot 'System32\\wscript.exe' } else { 'wscript.exe' }
$action = New-ScheduledTaskAction -Execute $wscript -Argument ${psLiteral(args)} -WorkingDirectory ${psLiteral(launch.cwd)}
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user.Name
$principal = New-ScheduledTaskPrincipal -UserId $user.Name -LogonType Interactive
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
$settings.ExecutionTimeLimit = 'PT0S'
Register-ScheduledTask -TaskName $name -Principal $principal -Trigger $trigger -Action $action -Settings $settings -Description ${psLiteral(`${marker}: ${target}`)} | Out-Null
try { Start-ScheduledTask -TaskName $name }
catch { Unregister-ScheduledTask -TaskName $name -Confirm:$false; throw }`
}

function removeWindowsLauncher(file: string): void {
  if (!existsSync(file)) return
  if (!readFileSync(file, 'utf8').includes(marker)) return
  unlinkSync(file)
}

function installTask(launch: Launch, ipcPath: string): void {
  const launcherPath = windowsLauncherPath()
  if (/[\r\n"]/u.test(launcherPath)) throw new Error('Service paths must not contain line breaks or quotes.')
  const existed = existsSync(launcherPath)
  const previous = existed ? readFileSync(launcherPath, 'utf8') : undefined
  if (existed && !previous!.includes(marker)) {
    throw new Error(`Refusing to overwrite unmanaged launcher ${launcherPath}`)
  }
  mkdirSync(dirname(launcherPath), { recursive: true })
  writeFileSync(launcherPath, windowsLauncherScript(launch), { mode: 0o600 })
  try {
    powershell(registerTask(launch, ipcPath, launcherPath))
  } catch (error) {
    if (previous !== undefined) writeFileSync(launcherPath, previous, { mode: 0o600 })
    else if (existsSync(launcherPath)) unlinkSync(launcherPath)
    throw error
  }
}

function run(command: string, ...args: string[]): string {
  return execFileSync(command, args, { encoding: 'utf8', stdio: 'pipe', windowsHide: true }).trim()
}

function powershell(script: string): string {
  return run('powershell.exe', '-NoProfile', '-NonInteractive', '-Command', script)
}

async function removeTask(): Promise<void> {
  const target = powershell(`${taskContext}
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$task = Get-ScheduledTask -TaskPath '\\' | Where-Object TaskName -eq $name
if (!$task) { exit 0 }
if (!$task.Description.StartsWith('${marker}: ')) { throw 'Unmanaged task' }
if ($task.State -eq 'Running') { $task.Description.Substring(${marker.length + 2}) } else { 'stopped' }`)
  const defaultLauncher = windowsLauncherPath()
  if (!target) {
    removeWindowsLauncher(defaultLauncher)
    return
  }
  let launcherPath = defaultLauncher
  if (target !== 'stopped') {
    const { ipcPath, lockPath } = JSON.parse(target)
    if (typeof ipcPath !== 'string' || typeof lockPath !== 'string') throw new Error('Invalid Wrenyard task description')
    launcherPath = join(dirname(lockPath), windowsLauncherFile)
    await stopDaemonAt(ipcPath, lockPath)
  }
  powershell(`${taskContext}
Stop-ScheduledTask -TaskName $name
Unregister-ScheduledTask -TaskName $name -Confirm:$false`)
  removeWindowsLauncher(launcherPath)
  if (launcherPath !== defaultLauncher) removeWindowsLauncher(defaultLauncher)
}

export function daemonService(platform = process.platform, home = homedir(), uid = process.getuid?.()) {
  if (platform === 'win32') return {
    install: (launch: Launch, ipcPath: string) => { installTask(launch, ipcPath) },
    uninstall: removeTask,
  }
  const mac = platform === 'darwin'
  if (!mac && platform !== 'linux') throw new Error(`Daemon services are unsupported on ${platform}`)
  const file = mac ? join(home, 'Library/LaunchAgents', `${label}.plist`) : join(home, '.config/systemd/user', unit)
  const domain = `gui/${uid}`
  return {
    install(launch: Launch) {
      const logs = resolveWrenyardLogsDir()
      if (mac) mkdirSync(logs, { recursive: true })
      mkdirSync(dirname(file), { recursive: true })
      writeFileSync(file, mac ? launchAgent(launch, logs) : systemdUnit(launch), { flag: 'wx', mode: 0o600 })
      try {
        if (mac) run('launchctl', 'bootstrap', domain, file)
        else run('systemctl', '--user', 'daemon-reload')
      } catch (error) {
        unlinkSync(file)
        throw error
      }
      if (!mac) {
        try { run('systemctl', '--user', 'enable', '--now', unit) }
        catch (error) {
          this.uninstall()
          throw error
        }
      }
    },
    uninstall() {
      if (!existsSync(file)) return
      if (!readFileSync(file, 'utf8').includes(marker)) throw new Error(`Refusing to remove unmanaged service ${file}`)
      if (mac) {
        try { run('launchctl', 'bootout', `${domain}/${label}`) }
        catch (error) {
          // launchctl reports ESRCH when the agent is already unloaded.
          if ((error as { status?: number }).status !== 3) throw error
        }
      } else run('systemctl', '--user', 'disable', '--now', unit)
      unlinkSync(file)
      if (!mac) run('systemctl', '--user', 'daemon-reload')
    },
  }
}
