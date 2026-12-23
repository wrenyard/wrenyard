import { lstatSync, mkdirSync } from 'node:fs'
import { lstat, mkdir, readdir, realpath, rm } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { resolveWrenyardEvidenceDir, resolveWrenyardStateRoot } from '@wrenyard/paths'
import { discoverProjectsAsync, getAncestorChain } from '../project/loader.mts'
import { isMissing } from '../workspace/file-io.mts'
import { commitMessagePrompt } from '../project/commit-hygiene.mts'
import { TicketError, type Ticket } from '../ticket/types.mts'
import { attachmentPrompt, type AttachmentSource } from '../ticket/attachments.mts'
import { declaresE2E } from '../ticket/e2e.mts'
import { workspaceSkills } from '../workspace/skills.mts'

export const workerDeliveryPolicy = [
  'Your first priority is to complete the ticket’s declared requirements and pass its acceptance criteria. Make the smallest change that satisfies the ticket. Leave unrelated cleanup, speculative safeguards, and follow-up improvements out of the current ticket.',
  'To delete a file or directory, use only one simple, direct command in a single shell with the exact literal path.',
  'Before recursive deletion, verify that the target path is non-empty, is not a drive or filesystem root, and resolves strictly inside the intended directory. Stop if any check fails or cannot be verified.',
  'Never use nested shells (such as Bash → PowerShell → cmd.exe), dynamically assembled code or escaped scripts for recursive deletion.',
  "For recursive deletion, run `rm -rf -- '<exact path>'` directly in a POSIX shell or `Remove-Item -LiteralPath '<exact path>' -Recurse -Force` directly in Windows PowerShell.",
].join('\n')

function workerTempPrompt(dir: string): string[] {
  return [
    `Temporary directory: ${dir}`,
    'TMPDIR, TEMP and TMP point to it. Put every temporary file there, including test state, browser profiles, copied state directories and temporary exports. Do not write directly to the system-wide /tmp.',
    'The system deletes this directory after the ticket is delivered or its worktree is released. Save media for the `evidence` tool in the worktree or in $WRENYARD_EVIDENCE_DIR.',
    '',
  ]
}

function* evidenceDirectoryComponents(dir: string) {
  const evidence = resolveWrenyardEvidenceDir()
  const name = relative(evidence, dir)
  if (!name || isAbsolute(name) || name === '..' || name.startsWith(`..${sep}`)) {
    throw new TicketError('invalid_acceptance_evidence', 'Expected a ticket evidence directory.')
  }
  let path = resolveWrenyardStateRoot()
  for (const part of relative(path, dir).split(sep)) {
    path = join(path, part)
    yield path
  }
}

function rejectEvidenceSymlink(stat?: { isSymbolicLink(): boolean }) {
  if (stat?.isSymbolicLink()) throw new TicketError('invalid_acceptance_evidence', 'Evidence directories must not be symbolic links.')
}

export function ensureEvidenceDirectory(dir: string): void {
  for (const path of evidenceDirectoryComponents(dir)) rejectEvidenceSymlink(lstatSync(path, { throwIfNoEntry: false }))
  mkdirSync(dir, { recursive: true })
}

export async function ensureEvidenceDirectoryAsync(dir: string): Promise<string> {
  for (const path of evidenceDirectoryComponents(dir)) {
    const info = await lstat(path).catch(error => {
      if (!isMissing(error)) throw error
      return undefined
    })
    rejectEvidenceSymlink(info)
  }
  await mkdir(dir, { recursive: true })
  const state = resolveWrenyardStateRoot()
  const canonical = join(await realpath(state), relative(state, dir))
  if (await realpath(dir) !== canonical) {
    throw new TicketError('invalid_acceptance_evidence', 'Evidence directories must not be symbolic links.')
  }
  return canonical
}

export function workerMediaPath(key: string, todoId: string | null) {
  return join(resolveWrenyardEvidenceDir(), key, todoId ?? '', 'current')
}

export async function workerMediaDir(key: string, todoId: string | null) {
  const dir = workerMediaPath(key, todoId)
  await ensureEvidenceDirectoryAsync(dir)
  return dir
}

export async function clearWorkerMedia(key: string, todoId: string) {
  const inbox = await ensureEvidenceDirectoryAsync(workerMediaPath(key, todoId))
  for (const name of await readdir(inbox)) await rm(join(inbox, name), { recursive: true, force: true })
}

export function evidenceArchivePath(root: string, attempt: number, round: number) {
  return join(root, `attempt-${attempt}-round-${round}`)
}

function workerVisualEvidencePrompt(ticket: Pick<Ticket, 'e2e' | 'meta'>): string[] {
  const fresh = ticket.meta?.rework?.verification === 'media'
  const declared = declaresE2E(ticket)
  if (!declared && !fresh) return ['Only capture product media on explicit human request. When requested, call the `evidence` tool with the captured file and a Markdown description. Never use commit history as visual evidence.']
  const capture = declared
    ? [
      `For the declared E2E items (${ticket.e2e!.map(item => `${item.id}: ${item.title}`).join(', ')}), capture real product screenshots or demonstration videos, then call the \`evidence\` tool with file, description and the matching e2e id.`,
      ...(fresh ? ['Capture fresh product media for the E2E items specified in the rework brief.'] : []),
    ]
    : [
      'For media verification, capture fresh product media only if the human rework brief explicitly requests it.',
      'When requested, call the `evidence` tool with the captured file and a Markdown description.',
    ]
  return [
    ...capture,
    'The evidence tool creates the required description file and archive location automatically.',
    'Never use git log or commit history screenshots as visual evidence.',
  ]
}

type WorkerTicket = Pick<Ticket, 'key' | 'project' | 'labels' | 'meta' | 'attachments' | 'e2e'> & Partial<Pick<Ticket, 'spec_tests' | 'acceptance'>>

export async function readWorkerContext(workspace: string, projectId: string | null) {
  const project = projectId && (await discoverProjectsAsync(workspace)).get(projectId)
  const projectDirs = project ? getAncestorChain(project).map(node => node.dirPath) : []
  const agents = projectDirs.map(dir => join(dir, 'AGENTS.md'))
  const memoryIndex = join(workspace, 'MEMORY.md')
  const memory = await lstat(memoryIndex).catch(error => {
    if (!isMissing(error)) throw error
  })
  const ci = project ? project.config.automation?.ci ?? [] : []
  return { agents, ci, rootContextFiles: memory?.isFile() ? [...agents, memoryIndex] : agents, skills: await workspaceSkills(workspace, projectId) }
}

export async function workerContext(workspace: string, ticket: WorkerTicket, evidenceDir: string, attachments: AttachmentSource[] = [ticket], tempDir?: string) {
  return formatWorkerContext(workspace, ticket, evidenceDir, attachments, await readWorkerContext(workspace, ticket.project), tempDir)
}

export function formatWorkerContext(workspace: string, ticket: WorkerTicket, evidenceDir: string, attachments: AttachmentSource[],
  { agents, ci, rootContextFiles, skills }: Awaited<ReturnType<typeof readWorkerContext>>, tempDir?: string) {
  const env = {
    WRENYARD_AGENT_ACTOR: `worker:${ticket.meta?.todo_id ?? ticket.key}`,
    WRENYARD_SCOPE: 'ticket', WRENYARD_TICKET_KEY: ticket.key, WRENYARD_WORKSPACE: workspace,
    WRENYARD_AGENT_FILES: JSON.stringify(agents),
    WRENYARD_LABELS: JSON.stringify(ticket.labels), WRENYARD_EVIDENCE_DIR: evidenceDir,
  }
  const files = attachmentPrompt(workspace, ...attachments)
  const systemPrompt = [
    `Workspace (read-only): ${workspace}`, 'Read applicable workspace and project context files, where present:', ...rootContextFiles,
    `Resolve workspace-relative spec paths against ${workspace}.`, '',
    ...(tempDir ? workerTempPrompt(tempDir) : []),
    'Before committing, run only the smallest checks needed for your changes, such as affected unit tests or a targeted type check. Leave full CI to the system.',
    'The system automatically runs the configured checks before merge and will notify you of failures to fix.',
    ...ci.map(item => `- automation.ci: ${item.command}`),
    ...(ticket.spec_tests ?? []).filter(test => test.command?.trim()).map(test => `- spec_tests ${test.id}: ${test.command}`),
    ...(ticket.acceptance?.command?.trim() ? [`- acceptance: ${ticket.acceptance.command}`] : []), '',
    'Use state://evidence/ references or relative descriptions in ticket reports. Keep absolute paths for local tool calls.',
    ...workerVisualEvidencePrompt(ticket),
    ...(files.length ? ['Read images and text directly when needed. PDF and video files must not be decoded as images. Keep every attachment out of the code repository.'] : []),
    commitMessagePrompt(ticket.key, ticket.meta?.todo_id),
  ].join('\n')
  const taskContext = [ticket.labels.length && `## Labels\n${env.WRENYARD_LABELS}`, files.join('\n')].filter(Boolean).join('\n\n')
  return { systemPrompt, taskContext, env, agents, skills }
}
