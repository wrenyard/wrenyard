import { mkdir, readFile, readdir, stat } from 'node:fs/promises'
import { readOptionalText } from '../workspace/file-io.mts'
import { homedir, userInfo } from 'node:os'
import { join, resolve } from 'node:path'
import { resolveWrenyardStateRoot, workspaceHash } from '@wrenyard/paths'
import { describeEvidence } from './evidence-derivatives.mts'
import { assertRealInside } from '../../daemon/services/bot-agents/config.mts'
import { commitMessageToken, privatePathToken, readCommitMessages, redactWorktreeRoots, type CommitMessageRules } from '../project/commit-hygiene.mts'
import { KEY_PATTERN, persistAsync, underLockAsync } from '../ticket/persistence.mts'
import { TicketBoard } from '../ticket/store.mts'
import { htmlFile } from '../ticket/attachments.mts'
import { factTicketFiles } from '../ticket/files.mts'
import { TicketError, type AcceptanceArtifactMeta, type TicketView } from '../ticket/types.mts'
import { resolveWorkspaceSpecPath } from '../workspace/doc-paths.mts'
import { runGit } from '../vcs/git.mts'
import { buildFactPack, type AcceptanceFact, type FactPack, type FactPackInput, type MergePreview, type PrivacyScan } from './ticket-fact-pack.mts'
import type { SpecResult } from './acceptance.mts'
import type { RuntimeTodoRecord } from './types.mts'
import { workerFacts } from './worker-runner.mts'

const generatedDirs = ['node_modules', 'dist', 'build', 'out', 'coverage', 'generated', '.artifacts', '.cache', '.next', '.turbo']
const lockfiles = ['*.lock', '*.lockfile', 'pnpm-lock.yaml', 'package-lock.json', 'npm-shrinkwrap.json', 'bun.lockb', 'go.sum']
const patchPaths = [
  ...generatedDirs.map(dir => `:(exclude,glob,icase)**/${dir}/**`),
  ...lockfiles.map(file => `:(exclude,glob,icase)**/${file}`),
]
const diffFlags = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames']

async function commitMessages(worktree: string, range: string) {
  try { return await readCommitMessages(worktree, range) } catch { return null }
}

function scanPrivacy(patch: string | null, commits: Awaited<ReturnType<typeof commitMessages>>, rules: CommitMessageRules): PrivacyScan {
  if (patch === null || !commits) return { status: 'unavailable' }
  const home = homedir()
  let login: string | undefined
  try { login = userInfo().username } catch { /* An account may lack a system user record. */ }
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const accounts = [...new Set([login, process.env.USER, process.env.USERNAME, process.env.LOGNAME].filter((name): name is string => !!name))]
  const username = accounts.length ? new RegExp(`(?<![\\w-])(?:${accounts.map(escape).join('|')})(?![\\w-])`, 'i') : null
  const keys = rules.prefixes.length ? new RegExp(`\\b(?:${rules.prefixes.join('|')})-[1-9]\\d*\\b`, 'i') : null
  let paths = 0
  let ticketKeys = 0
  let usernames = 0
  function scan(line: string) {
    if (privatePathToken(line, rules.privateRoots) || (home.length > 1 && line.includes(home))) paths++
    if (keys?.test(line) || (rules.todoId && line.includes(rules.todoId))) ticketKeys++
    if (username?.test(line)) usernames++
  }
  let hunks = false
  for (const line of patch.split('\n')) {
    if (line.startsWith('diff --git ')) {
      hunks = false
      scan(line)
    } else if (line.startsWith('@@')) hunks = true
    else if (hunks && line.startsWith('>')) scan(line.slice(1))
  }
  for (const { message } of commits) for (const line of message.split('\n')) scan(line)
  return { status: paths || ticketKeys || usernames ? 'findings' : 'passed', paths, ticketKeys, usernames }
}

export async function candidateRange(candidate: string, branch: string, git: (...args: string[]) => Promise<string | null>) {
  const target = (await git('rev-parse', '--verify', `refs/heads/${branch}^{commit}`))?.trim()
  if (!target) throw new TicketError('candidate_base_unavailable', 'The target branch could not be resolved.')
  const base = (await git('merge-base', '--all', target, candidate))?.trim()
  if (!base || !/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(base)) {
    throw new TicketError('candidate_base_unavailable', 'A unique candidate merge base is required to rebuild review evidence.')
  }
  return { target, base, range: `${base}..${candidate}` }
}

async function gitFacts(todo: RuntimeTodoRecord, candidate: string, defaultBranch: string, rules: CommitMessageRules): Promise<FactPackInput['git']> {
  const { worktree_path: worktree, base_sha: dispatchBase } = todo
  if (!worktree) throw new TicketError('missing_worktree', 'Candidate facts require a worktree.')
  const git = async (...args: string[]) => {
    const result = await runGit(worktree, ['--no-replace-objects', ...args], { work: 'git' })
    return result.code === 0 ? result.stdout : null
  }
  const { target, base, range } = await candidateRange(candidate, defaultBranch, git)
  const [stat, patch, history, status, commits] = await Promise.all([
    git('diff', ...diffFlags, '--stat', range, '--'),
    git('diff', ...diffFlags, '--patch', range, '--', ...patchPaths),
    git('-c', 'core.quotePath=false', 'log', '--format=', '--patch', '--diff-merges=first-parent', ...diffFlags,
      '--unified=0', '--output-indicator-new=>', range, '--'),
    git('--no-optional-locks', 'status', '--porcelain', '-unormal'),
    commitMessages(worktree, range),
  ])
  const privacy = scanPrivacy(history, commits, rules)
  const mergePreview: MergePreview = { target, status: 'unavailable' }
  const redact = (text: string) => redactWorktreeRoots(text, rules.privateRoots)
  let commitHygiene: FactPackInput['git']['commitHygiene'] = null
  if (target) {
    commitHygiene = commits?.flatMap(({ sha, subject, message }) => {
      const token = commitMessageToken(message, rules)
      return token ? [{ sha, subject: redact(subject), token }] : []
    }) ?? null
    const { stdout, code } = await runGit(worktree, ['--no-replace-objects', 'merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', target, candidate], { work: 'git' })
    const [tree, ...paths] = stdout.split('\0')
    // Merge-tree status 1 also covers launch errors in the Git runner. A real
    // conflicted merge emits its tree id followed by NUL-delimited paths.
    if (code === 0) mergePreview.status = 'clean'
    if (code === 1 && /^[\da-f]{40}(?:[\da-f]{24})?$/.test(tree)) {
      mergePreview.status = 'conflicts'
      mergePreview.conflicts = [...new Set(paths.filter(Boolean))].sort()
    }
  }
  return { base, dispatchBase, candidate, commits: commits?.map(({ sha, subject }) => ({ sha, subject: redact(subject) })) ?? null,
    stat: stat === null ? null : redact(stat.trimEnd()), patch: patch === null ? null : redact(patch),
    worktreeClean: status === null ? null : !status, commitHygiene, privacy, mergePreview }
}

/** The text of one recorded spec path, read from wherever the document lives now; null when it cannot be read. */
async function specText(workspace: string, path: string): Promise<string | null> {
  const location = await resolveWorkspaceSpecPath(workspace, path)
  if (!location.available) return null
  const file = resolve(workspace, location.path)
  try {
    await assertRealInside(workspace, file)
    return (await stat(file)).isFile() ? await readFile(file, 'utf8') : null
  } catch { return null }
}

export async function collectFactPack(workspace: string, ticket: TicketView, todo: RuntimeTodoRecord, candidate: string,
  defaultBranch: string, rules: CommitMessageRules, tests: SpecResult[], acceptance: AcceptanceFact, artifacts: AcceptanceArtifactMeta[]) {
  const [facts, git, worker, evidence] = await Promise.all([
    ticketFacts(workspace, ticket), gitFacts(todo, candidate, defaultBranch, rules), workerFacts(todo),
    Promise.all(artifacts.map(artifact => describeEvidence(ticket.key, artifact))),
  ])
  return buildFactPack({ ...facts, git, worker, evidence, tests, acceptance })
}

async function ticketFacts(workspace: string, ticket: TicketView) {
  const related = await TicketBoard.read(workspace, board => ({
    parent: ticket.parent ? board.view(ticket.parent) : null,
    children: ticket.children.map(({ key }) => board.view(key)),
  }))
  const specs = await Promise.all(ticket.spec_paths.filter(path => !htmlFile.test(path)).map(async path => ({ path, text: await specText(workspace, path) })))
  return { ticket, ...related, specs, files: await factTicketFiles(workspace, ticket) }
}

/** Refresh mutable ticket facts while retaining the verified candidate snapshot. */
export async function currentFactPack(workspace: string, ticket: TicketView, verified?: FactPack): Promise<FactPack> {
  const current = buildFactPack({ ...await ticketFacts(workspace, ticket), tests: ticket.spec_tests,
    acceptance: { status: 'not-run' }, evidence: await Promise.all((ticket.meta?.acceptance_evidence ?? []).map(artifact => describeEvidence(ticket.key, artifact))),
    git: { base: '', candidate: '', commits: null, stat: null, patch: null, worktreeClean: null,
      commitHygiene: null, privacy: { status: 'unavailable' }, mergePreview: { target: null, status: 'unavailable' } },
    worker: { attempt: 0, resumes: 0, turns: 0, exitCode: null, elapsedMs: 0, toolCalls: {}, answer: null },
  })
  if (verified) {
    for (const name of ['commits', 'diff', 'gates', 'worker', 'evidence'] as const) {
      Object.assign(current.sections, { [name]: verified.sections[name] })
    }
  }
  return current
}

function factPackDir(workspace: string, key: string): string {
  if (!KEY_PATTERN.test(key)) throw new Error('Invalid fact pack ticket key.')
  return join(resolveWrenyardStateRoot(), 'ticket-chats', workspaceHash(workspace), key, 'fact-packs')
}

export async function storedFactPack(workspace: string, key: string, sequence?: number): Promise<string | undefined> {
  if (!sequence || !Number.isSafeInteger(sequence) || sequence < 1) return
  const path = join(factPackDir(workspace, key), `${sequence}.json`)
  try { await stat(path); return path } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
}

export async function storeFactPack(workspace: string, key: string, pack: FactPack): Promise<number> {
  const dir = factPackDir(workspace, key)
  await mkdir(dir, { recursive: true, mode: 0o700 })
  return underLockAsync(dir, async () => {
    const latest = (await readdir(dir)).reduce((max, name) => /^[1-9]\d*\.json$/.test(name) ? Math.max(max, Number(name.slice(0, -5))) : max, 0)
    // Acceptance can resume between the fact-pack rename and saving the todo.
    if (latest && await readOptionalText(join(dir, `${latest}.json`)) === `${JSON.stringify(pack, null, 2)}\n`) return latest
    const next = latest + 1
    if (!Number.isSafeInteger(next)) throw new Error('Fact pack sequence is exhausted.')
    await persistAsync(dir, { [`${next}.json`]: pack })
    return next
  }, true)
}
