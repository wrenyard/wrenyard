import { hostname } from 'node:os'
import { realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundledSuiteRoot, readSuiteVersion, runningFromBundle } from '@wrenyard/daemon/layout/suite-root'
import suitePackage from '../../../package.json' with { type: 'json' }
import componentVersions from '../../../contracts/versions.json' with { type: 'json' }
import { handleDaemonRun, handleDaemonService, handleDaemonStop } from './commands/daemon.mts'
import { handleAgent } from './commands/agent.mts'
import { handleDoctor } from './commands/doctor.mts'
import { handleInit, INIT_USAGE } from './commands/init.mts'
import { handlePipeline } from './commands/pipeline.mts'
import { handleProject } from './commands/project.mts'
import { PROJECT_ADD_USAGE } from './commands/project-add.mts'
import { handleWorkspace } from './commands/workspace.mts'
import { handleTicket } from './commands/ticket.mts'
import { handleRouter } from './commands/router.mts'
import { handleStatus } from './commands/status.mts'
import { handleStorage } from './commands/storage.mts'
import { resolveCliArgs } from './args.mts'
import { errorMessage } from './shared.mts'

export { parsePowerShellWrenyardArgs, resolveCliArgs } from './args.mts'
export { resolveRepoDir, resolveWorkDir } from './shared.mts'

export async function runWrenyardCli(argv = process.argv.slice(2)): Promise<number> {
  const args = resolveCliArgs(argv)
  const command = args[0]
  const subcommand = args[1]

  try {
    if (command === undefined || command === '--help' || command === '-h' || command === 'help') {
      printUsage()
      return 0
    }
    if (command === '--version' || command === '-v' || command === 'version') {
      console.log(versionText())
      return 0
    }

    switch (command) {
      case 'init':
        return await handleInit(args.slice(1))
      case 'daemon':
        if (!subcommand || subcommand === '--help' || subcommand === '-h') {
          console.error(DAEMON_USAGE)
          return subcommand ? 0 : 1
        }
        if (subcommand === 'run') {
          // `daemon run` owns the foreground process and streams lifecycle logs,
          // so it has no JSON result. Accept --json by explaining the stream
          // instead of forwarding it to the strict foreground parser.
          const runArgs = args.slice(2)
          if (runArgs.includes('--json')) {
            console.error('wrenyard daemon run is a foreground log stream; --json does not apply. Lifecycle readiness is reported on stderr and the daemon log.')
          }
          return handleDaemonRun(runArgs.filter((arg) => arg !== '--json'))
        }
        if (subcommand === 'install' || subcommand === 'uninstall') return await handleDaemonService(subcommand, args.slice(2))
        if (subcommand === 'stop') return handleDaemonStop(args.slice(2))
        if (subcommand === 'status') return handleStatus(args.slice(2))
        console.error(DAEMON_USAGE)
        return 1
      case 'agent':
        return await handleAgent(args.slice(1))
      case 'pipeline':
        return await handlePipeline(args.slice(1))
      case 'project':
        return await handleProject(args.slice(1))
      case 'workspace':
        return handleWorkspace(args.slice(1))
      case 'router':
        return handleRouter(args.slice(1))
      case 'ticket':
        return handleTicket(args.slice(1))
      case 'status':
        return handleStatus(args.slice(1))
      case 'doctor':
        return await handleDoctor(args.slice(1))
      case 'storage':
        return handleStorage(args.slice(1))
      default:
        printUsage()
        return 1
    }
  } catch (error) {
    console.error(errorMessage(error))
    return 1
  }
}

const DAEMON_USAGE = `Usage: wrenyard daemon <run|stop|status|install|uninstall>
  install   [--config path] [--json]   Register and start the current user's service
  uninstall [--json]                   Stop and remove the service, keeping user data
  run     [--config path] [--work-dir path]   (foreground log stream; --json does not apply)
  stop    [--config path] [--force] [--json]
  status  [--config path] [--json]`

export function printUsage(): void {
  console.log(`Wrenyard v2

Usage:
  ${INIT_USAGE}
  ${PROJECT_ADD_USAGE}
  wrenyard daemon <run|stop|status|install|uninstall> [--config path] [--force] [--json]
  wrenyard -v | --version
  wrenyard status [--config path] [--json]
  wrenyard storage [preview] [--category <id>] [--json] / wrenyard storage run --apply [--category <id>] [--json]
  wrenyard doctor [--config path] [--json]
  wrenyard agent send <bot-id> <text> [--config path] [--json]
  wrenyard pipeline list [--project <project>] [--env <env>] [--config path] [--json]
  wrenyard pipeline run <project>:<id> [--reason <text>] [--config path] [--json]
  wrenyard pipeline logs <runId> [--offset <n>] [--limit <n>] [--tail <n>] [--config path] [--json]
  wrenyard pipeline stop <runId> [--config path] [--json]
  wrenyard pipeline toggle <project>:<id> <on|off> [--config path] [--json]
  wrenyard project list [--config path] [--json]
  wrenyard project describe <project> [--config path] [--json]
  wrenyard project status <project> [--config path] [--json]
  wrenyard project pull <project> [--config path] [--json]
  wrenyard project push <project> [--config path] [--json]
  wrenyard project diff <project> [--worktree id] [--staged] [--path p]... [--config path] [--json]
  wrenyard project commit <project> [--worktree id] -m <message> <file>... [--config path] [--json]
  wrenyard project worktree list <project> [--config path] [--json]
  wrenyard project worktree create <project> [worktree_id] [--ref <localBranch> | --branch <localBranch>] [--config path] [--json]
  wrenyard project worktree remove <worktree_id> [--project <project>] [--config path] [--json]
  wrenyard project worktree merge <project> <worktree_id> [--config path] [--json]
  wrenyard project worktree rebase <project> <worktree_id> [--config path] [--json]
  wrenyard workspace sync [--config path] [--json]
  wrenyard workspace status [--config path] [--json]
  wrenyard workspace diff [--staged] [--path p]... [--config path] [--json]
  wrenyard workspace commit -m <message> <file>... [--config path] [--json]
  wrenyard workspace push [--config path] [--json]
  wrenyard workspace pull [--config path] [--json]
  wrenyard workspace doc list <project> [--kind <kind>] [--config path] [--json]
  wrenyard workspace doc read <project> <kind> <name> [--config path] [--json]
  wrenyard workspace doc create <project> <kind> <slug> --file <f> [--config path] [--json]
  wrenyard workspace doc update <project> <kind> <name> --file <f> --base <version> [--config path] [--json]
  wrenyard workspace doc edit <project> <kind> <name> --old <text> --new <text> [--base <version>] [--config path] [--json]
  wrenyard workspace doc delete <project> <kind> <name> --base <version> [--config path] [--json]
  wrenyard ticket <create|list|tree|board|show|update|attachments|comment|link|unlink|spec|session|start|deliver|rework|close|reopen|runtime> [--workspace dir] [--config path] [--json]
  wrenyard ticket <command> --help
  wrenyard router <status|drain|resume|tick> [--workspace dir] [--config path] [--json]
  wrenyard router todo list [--project p] [--status status] [--workspace dir] [--config path] [--json]
  wrenyard router --help
Notes:
  Every business command accepts --json; those that already emit JSON keep the
  same result shape.
Run 'wrenyard daemon run' in the foreground or 'wrenyard daemon install' for a background service.
Host: ${hostname()}`)
}

/** Installed suite version and component versions. */
export function versionText(): string {
  const version = runningFromBundle ? readSuiteVersion(bundledSuiteRoot, suitePackage.version) : suitePackage.version
  return [`wrenyard ${version}`, ...Object.entries(componentVersions).map(([name, value]) => `${name}: ${String(value)}`)].join('\n')
}

export function isCliEntrypoint(entry = process.argv[1]): boolean {
  if (runningFromBundle) return true
  if (!entry) return false
  return realpathSync(resolve(entry)) === realpathSync(fileURLToPath(import.meta.url))
}

export async function runCliEntrypoint(): Promise<void> {
  const command = resolveCliArgs()[0]
  const code = await runWrenyardCli()
  if (command === 'daemon' && code === 0) return
  process.exitCode = code
}

// Run only when this module is the CLI entrypoint (or the SEA bundle); importing it is inert.
if (isCliEntrypoint()) {
  runCliEntrypoint().catch((error) => {
    console.error(errorMessage(error))
    process.exitCode = 1
  })
}
