import { TicketError } from '../ticket/types.mts'
import { runGit } from '../vcs/git.mts'
import { GitCommandError } from './git-failure.mts'

export const privateHomePath = /\/(?:Users|home)\/[^/\s]+|[A-Z]:\\Users\\[^\\\s]+/i

export interface CommitMessageRules {
  prefixes: readonly string[]
  todoId?: string | null
  /** Configured managed worktree roots. Private host paths like a home directory: none may appear in committed text. */
  privateRoots?: readonly string[]
}

export interface CommitHygieneViolation {
  sha: string
  subject: string
  token: string
}

function privateRootPattern(root: string, flags: string): RegExp {
  const separator = String.raw`(?:/|\\{1,2})`
  const literal = root === '/' ? '/' : root.split(/[/\\]/u)
    .map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join(separator)
  const boundary = String.raw`(?=\.(?:\s|$)|(?![\p{L}\p{N}_.@%+-]))`
  // A filesystem root needs a managed worktree ID to identify a private path.
  if (/[/\\]$/u.test(root)) {
    return new RegExp(String.raw`(?<![\p{ID_Continue}./\\-])${literal}[A-Za-z0-9_-]{8}${boundary}`, flags)
  }
  return new RegExp(`${literal}${boundary}`, flags)
}

export function redactWorktreeRoots(text: string, roots: readonly string[] = []): string {
  for (const root of [...roots].sort((a, b) => b.length - a.length)) {
    text = text.replace(privateRootPattern(root, 'giu'), '[private path]')
  }
  return text
}

/** `[private home path]`, `[private path]` for a configured worktree root, or undefined. */
export function privatePathToken(text: string, privateRoots: readonly string[] = []): string | undefined {
  if (privateHomePath.test(text)) return '[private home path]'
  return privateRoots.some(root => privateRootPattern(root, 'iu').test(text)) ? '[private path]' : undefined
}

export function commitMessageToken(message: string, { prefixes, todoId, privateRoots }: CommitMessageRules): string | undefined {
  // Ticket key prefixes are alphanumeric, so they need no escaping in the pattern.
  const key = prefixes.length ? message.match(new RegExp(`\\b(?:${prefixes.join('|')})-\\d+\\b`, 'i'))?.[0] : undefined
  if (key) return key
  if (todoId && message.toLowerCase().includes(todoId.toLowerCase())) return todoId
  return privatePathToken(message, privateRoots)
}

export async function readCommitMessages(worktree: string, range: string) {
  const { code, stdout, stderr } = await runGit(worktree, ['--no-replace-objects', 'log', '--no-show-signature', '--encoding=UTF-8', '-z',
    '--format=%H%x00%s%x00%B', range, '--'], { env: { ...process.env, LC_ALL: 'C' } })
  if (code !== 0) throw new GitCommandError('log', stderr)
  const fields = stdout.split('\0')
  const commits: { sha: string; subject: string; message: string }[] = []
  for (let i = 0; i + 2 < fields.length; i += 3) {
    commits.push({ sha: fields[i], subject: fields[i + 1], message: fields[i + 2] })
  }
  return commits
}

export async function commitHygiene(worktree: string, head: string, defaultBranch: string, rules: CommitMessageRules): Promise<CommitHygieneViolation[]> {
  return (await readCommitMessages(worktree, `refs/heads/${defaultBranch}..${head}`)).flatMap(({ sha, subject, message }) => {
    const token = commitMessageToken(message, rules)
    return token ? [{ sha, subject: redactWorktreeRoots(subject, rules.privateRoots), token }] : []
  })
}

export function assertCommitHygiene(violations: CommitHygieneViolation[]): void {
  if (violations.length) throw new TicketError('commit_hygiene', describeCommitHygiene(violations))
}

export function describeCommitHygiene(violations: CommitHygieneViolation[]): string {
  const path = new RegExp(`${privateHomePath.source}[^\\s]*`, 'gi')
  return violations.map(({ sha, subject, token }) => `${sha.slice(0, 12)} ${subject.replace(path, '[private home path]')} (${token})`).join('\n')
}

export function commitMessagePrompt(key: string, todoId?: string | null): string {
  const prefix = key.split('-')[0]
  const id = todoId ? `, the todo id ${todoId}` : ''
  return `Use English Conventional Commit messages. Never write ${key}, any ${prefix}-<number> ticket key${id}, local paths or user names in commit messages.`
}
