import { createHash } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { projectCommandEnv } from '../project/env.mts'
import { bootstrapWorktree, resolveProjectAsync } from '../project/worktree-driver.mts'
import { runGit } from '../vcs/git.mts'
import type { Lease } from '../resources/budget-manager.mts'
import { TicketError, type CiItem } from '../ticket/types.mts'
import { observeBaselineCi } from './ci.mts'
import { CI_COMMAND_TIMEOUT_MS, runCommand, type AcceptanceRun } from './acceptance.mts'

/** Require matching diagnostics. Exit status alone also covers missing dependencies and unrelated failures. */
export function diagnosticFingerprint(output: string | undefined): string | undefined {
  const lines = output?.replace(/\x1b\[[0-9;]*m/g, '').split(/\r?\n/).map(line => line.trim())
    .filter(line => /\b(?:error|failed|fail|exception|assertionerror|panic|fatal|TS\d+)\b/i.test(line) &&
      !/^(?:ELIFECYCLE|ERR_PNPM|Tests? Files?\s|Tests\s|Command failed|Error: Command failed)/i.test(line))
  return lines?.length ? createHash('sha256').update(lines.sort().join('\n')).digest('hex') : undefined
}

/** A bounded control run, on the exact integration base and with the project's normal bootstrap. */
export async function probeBaseline(project: string, commit: string, command: string, exit: number, fingerprint: string,
  run: AcceptanceRun & { key: string; item: CiItem; index: number; target: string }, lease?: Lease) {
  const { checkout, bootstrap } = await resolveProjectAsync(run.workspace, project)
  const root = await mkdtemp(join(tmpdir(), 'ci-control-'))
  const tree = join(root, 'target')
  try {
    const added = await runGit(checkout, ['worktree', 'add', '--detach', tree, commit], { work: 'git', signal: run.signal })
    if (added.code !== 0) return
    await bootstrapWorktree(checkout, tree, bootstrap)
    const env = await projectCommandEnv(run.workspace, project, tree, run.todoId)
    using live = observeBaselineCi(run.workspace, run.key, run.item, run.index, run.target)
    const result = await runCommand(tree, command, [], env, CI_COMMAND_TIMEOUT_MS, lease, run, live.output)
    if (!result.passed && result.exit === String(exit) && diagnosticFingerprint(result.output.replaceAll(tree, '.')) === fingerprint) {
      return { commit, fingerprint }
    }
  } catch (error) {
    run.signal?.throwIfAborted()
    if (error instanceof TicketError && error.code === 'acceptance_busy') throw error
    // A control that cannot run never supplies evidence against the target.
    console.warn('Could not compare integration failure with target CI', error)
  } finally {
    await runGit(checkout, ['worktree', 'remove', '--force', tree], { work: 'git' })
    await rm(root, { recursive: true, force: true })
  }
}
