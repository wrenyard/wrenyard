import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { vi } from 'vitest'

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trimEnd()
}

export function useLocalSubmodules(): void {
  // This config applies only to Git commands spawned in the test.
  vi.stubEnv('GIT_CONFIG_COUNT', '1')
  vi.stubEnv('GIT_CONFIG_KEY_0', 'protocol.file.allow')
  vi.stubEnv('GIT_CONFIG_VALUE_0', 'always')
}

export function initRepo(root: string, name: string): string {
  const checkout = join(root, name)
  git(root, 'init', '-qb', 'main', checkout)
  git(checkout, 'config', 'user.name', 'Fixture')
  git(checkout, 'config', 'user.email', 'noreply@github.com')
  writeFileSync(join(checkout, 'tracked.txt'), 'initial\n')
  writeFileSync(join(checkout, '.gitignore'), 'cache/\n')
  commit(checkout, 'chore: initialize repository', 'tracked.txt', '.gitignore')
  return checkout
}

export function commit(path: string, message: string, ...files: string[]): string {
  git(path, 'add', '--', ...files)
  git(path, 'commit', '-qm', message)
  return git(path, 'rev-parse', 'HEAD')
}

export function registerProject(workspace: string, project: string, checkout: string, config: object = {}): void {
  const dir = join(workspace, 'projects', project)
  const name = project.split('/').at(-1)!
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, `${name}.fmproj`), JSON.stringify({ name, description: 'Git worktree fixture',
    hosts: { [hostname()]: checkout }, git: { remote: checkout, default_branch: 'main' }, ...config }))
}

export function addSubmodule(checkout: string, source: string, path: string): string {
  git(checkout, 'submodule', 'add', '-q', source, path)
  return commit(checkout, 'chore: add submodule', '.gitmodules', path)
}
