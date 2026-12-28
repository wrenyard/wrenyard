import { lstat, mkdir, readdir, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { stringify } from 'yaml'
import { isPortablePathSegment } from '@wrenyard/paths'
import { isNonLocalBranch } from '@wrenyard/protocol/common'
import type { ProjectProbeResult } from '@wrenyard/protocol/project'
import { nativeRealpathAsync, sameResolvedPath } from '../../config/worktree-roots.mts'
import { runGit } from '../vcs/git.mts'
import { isMissing, readRegularText } from '../workspace/file-io.mts'
import { discoverProjectsAsync, invalidateProjectCache, SKIP_DIRS } from './loader.mts'

function invalid(code: string, message: string) {
  return Object.assign(new Error(message), { code })
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  const result = await runGit(cwd, args)
  return result.code === 0 ? result.stdout.trim() : ''
}

async function localBranch(root: string, requested?: string): Promise<string> {
  const branches = (await git(root, 'for-each-ref', '--format=%(refname:strip=2)', 'refs/heads')).split(/\r?\n/u).filter(name => name && !isNonLocalBranch(name))
  if (!branches.length) throw invalid('no_branches', 'No local Git branches found. Create an initial commit before registering this project.')
  if (requested !== undefined) {
    if (!branches.includes(requested)) throw invalid('invalid_branch', 'Choose an existing local Git branch.')
    return requested
  }
  const origin = (await git(root, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD')).replace(/^origin\//u, '')
  const current = await git(root, 'branch', '--show-current')
  const branch = [origin, 'main', 'master', current].find(name => branches.includes(name))
  if (!branch) throw invalid('invalid_branch', 'Cannot determine the default branch. Provide --branch <local-branch>.')
  return branch
}

async function recommendations(root: string) {
  const entries = await readdir(root, { withFileTypes: true })
  const files = new Set(entries.filter(entry => entry.isFile()).map(entry => entry.name))
  const ci: string[] = []
  const prewarm: string[] = []
  if (files.has('package.json')) {
    const pkg = JSON.parse(await readRegularText(join(root, 'package.json')) ?? '{}')
    const declared = String(pkg.packageManager).split('@')[0]
    const locks = [['pnpm-lock.yaml', 'pnpm'], ['yarn.lock', 'yarn'], ['bun.lock', 'bun'], ['bun.lockb', 'bun']]
    const manager = ['pnpm', 'npm', 'yarn', 'bun'].includes(declared) ? declared
      : locks.find(([file]) => files.has(file))?.[1] ?? 'npm'
    const script = ['ci', 'test', 'check', 'build'].find(name => typeof pkg.scripts?.[name] === 'string')
    if (script) ci.push(`${manager} run ${script}`)
    prewarm.push('node_modules')
  }
  if (files.has('Cargo.toml')) {
    ci.push('cargo test')
    prewarm.push('target')
  }
  if (files.has('go.mod')) {
    ci.push('go test ./...')
    prewarm.push('vendor')
  }
  if (files.has('pyproject.toml')) {
    ci.push('python -m pytest')
    prewarm.push('.venv')
  }
  return { ci, prewarm }
}

function validName(name: string) {
  return /^[A-Za-z0-9._-]+$/u.test(name) && isPortablePathSegment(name) && !SKIP_DIRS.has(name)
}

/** CLI paths may start in a subdirectory. IPC always requires the checkout root itself. */
export async function probeGitProject(path: string, options: { branch?: string; allowSubdirectory?: boolean } = {}) {
  if (!isAbsolute(path) || path.includes('\0') || path.split(/[\\/]/u).includes('..') ||
      (process.platform === 'win32' && !/^[a-z]:[\\/]/iu.test(path))) {
    throw invalid('invalid_checkout', 'An absolute local Git path without traversal is required.')
  }
  const checkout = await git(path, 'rev-parse', '--show-toplevel')
  if (!checkout || !options.allowSubdirectory && !sameResolvedPath(await nativeRealpathAsync(path), await nativeRealpathAsync(checkout))) {
    throw invalid('not_git_root', 'Cannot find a Git checkout. Check the path and ensure Git is installed.')
  }
  const root = resolve(checkout)
  const [branch, checks] = await Promise.all([localBranch(root, options.branch), recommendations(root)])
  return { checkout_path: root, project: basename(root), default_branch: branch, ...checks }
}

export function suggestProjectName(name: string) {
  if (validName(name)) return name
  const cleaned = name.replace(/[^A-Za-z0-9._-]+/gu, '-').replace(/^[-.]+|[-.]+$/gu, '')
  return validName(cleaned) ? cleaned : 'project'
}

async function entry(path: string) {
  try { return await lstat(path) } catch (error) {
    if (isMissing(error)) return undefined
    throw error
  }
}

export async function addGitProject(workspace: string, input: Partial<ProjectProbeResult> & { checkout_path: string },
  options: { pool?: number; allowSubdirectory?: boolean } = {}) {
  const detected = await probeGitProject(input.checkout_path, { branch: input.default_branch, allowSubdirectory: options.allowSubdirectory })
  const { checkout_path: root, default_branch: branch, prewarm } = detected
  const name = input.project ?? detected.project
  if (!validName(name)) throw invalid('invalid_project_id', 'Invalid or reserved project name. Use letters, numbers, dots, underscores or hyphens.')
  const ci = input.ci ?? detected.ci
  if (ci.some(command => !command.trim() || command.includes('\0'))) throw invalid('invalid_ci', 'A delivery check requires a non-empty command.')
  const projects = join(workspace, 'projects')
  const dir = join(projects, name)
  const file = join(dir, `${name}.wyproj`)
  if ((await entry(projects))?.isSymbolicLink() || (await entry(dir))?.isSymbolicLink()) {
    throw invalid('invalid_project_id', 'Project directory cannot be a symbolic link.')
  }
  if (await entry(file) || await entry(join(dir, `${name}.fmproj`)) || (await discoverProjectsAsync(workspace)).has(name)) {
    throw invalid('project_exists', `Project '${name}' is already registered.`)
  }
  const project = {
    name, description: `${name} Git project`,
    git: { default_branch: branch },
    hosts: { [hostname()]: root },
    worktree: { pool: options.pool, prewarm },
    delivery: { checks: ci.map(command => ({ command })) },
  }
  await mkdir(dir, { recursive: true })
  const instructions = join(dir, 'AGENTS.md')
  if (!await entry(instructions)) await writeFile(instructions, `# ${name}\n\nFollow the repository's contribution guidelines and run the configured checks before committing.\n`, { flag: 'wx' })
  await writeFile(file, stringify(project), { flag: 'wx' })
  invalidateProjectCache()
  return { project: name, file, path: root, default_branch: branch, ci, prewarm, pool: options.pool }
}
