import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished, vi } from 'vitest'
// @ts-expect-error The standalone Node tool has no TypeScript declarations.
import { publishMain } from '../../tools/publish-main.mjs'

const releaseChecks = [
  [process.execPath, 'tools/check-public-identifiers.mjs', '--require-denylist'],
  ['pi', '--print'],
  ['pnpm', 'install', '--frozen-lockfile', '--offline', '--ignore-scripts'],
  ['pnpm', 'rebuild', 'node'],
  ['pnpm', 'exec', 'node', '--version'],
  ['pnpm', 'test'],
  ['pnpm', 'test:e2e'],
]

function repository() {
  const cwd = mkdtempSync(join(tmpdir(), 'publish-spec-'))
  onTestFinished(() => rmSync(cwd, { recursive: true, force: true }))
  const git = (...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim()
  const write = (name: string, text: string) => writeFileSync(join(cwd, name), text)
  git('init', '-b', 'main')
  git('config', 'user.name', 'Fixture')
  git('config', 'user.email', 'fixture@users.noreply.github.com')
  git('config', 'commit.gpgsign', 'false')
  mkdirSync(join(cwd, 'apps/web'), { recursive: true })
  write('package.json', '{"version":"2.0.9","devDependencies":{"node":"24.0.0"}}\n')
  write('apps/web/package.json', '{"version":"2.0.9"}\n')
  write('obsolete', 'old')
  git('add', '.')
  git('commit', '-m', 'base')
  const base = git('rev-parse', 'main')
  git('switch', '-c', 'rsi')
  git('rm', 'obsolete')
  write('source', 'intermediate content')
  git('add', 'source')
  git('commit', '-m', 'development')
  write('source', 'public change')
  git('commit', '-am', 'ready')
  write('source', 'uncommitted edit')
  const worktrees = git('worktree', 'list', '--porcelain')
  const notify = vi.fn()
  const approve = JSON.stringify({ verdict: 'approve', summary: 'reviewed', findings: [] })
  const run = vi.fn((command: string, args: string[], options: { cwd: string, input?: string, timeout?: number }) => {
    expect(options.cwd).not.toBe(cwd)
    expect(git('-C', options.cwd, 'rev-parse', 'HEAD')).toBe(base)
    expect(git('-C', options.cwd, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('HEAD')
    expect(readFileSync(join(options.cwd, 'source'), 'utf8')).toBe('public change')
    if (command === 'pi') {
      expect(args).toEqual(expect.arrayContaining(['--no-extensions', '--no-mcp', '--tools', 'read,grep,find,ls']))
      expect(options.timeout).toBeGreaterThan(0)
      expect(options.input).toContain('+public change')
      expect(options.input).toContain('2.0.10')
      expect(options.input).not.toContain('intermediate content')
      return { status: 0, stdout: approve }
    }
    return { status: 0, stdout: args[0] === 'exec' ? 'v24.0.0' : '' }
  })
  function unchanged() {
    expect(git('worktree', 'list', '--porcelain')).toBe(worktrees)
    expect(git('rev-parse', 'main')).toBe(base)
    expect(git('tag')).toBe('')
    expect(git('status', '--short')).toBe('M source')
    expect(readFileSync(join(cwd, 'source'), 'utf8')).toBe('uncommitted edit')
  }
  function commands() {
    return run.mock.calls.map(([cmd, args]) => cmd === 'pi' ? [cmd, args[0]] : [cmd, ...args])
  }
  return { cwd, base, git, run, notify, unchanged, commands }
}

it('publishes one linear snapshot with both version copies and skips a repeat nightly', async () => {
  const repo = repository()
  const { base, git, run, notify } = repo
  const result = await publishMain(['--no-push'], repo)
  expect(result).toMatchObject({ status: 'published', tag: 'v2.0.10', pushed: false })
  expect(git('show', '-s', '--format=%P', 'main')).toBe(base)
  expect(git('show', '-s', '--format=%s', 'main')).toBe('release: v2.0.10')
  expect(git('show', '-s', '--format=%an %cn', 'main')).toBe('Fixture Fixture')
  expect(git('show', '-s', '--format=%ae %ce', 'main')).toBe('fixture@users.noreply.github.com fixture@users.noreply.github.com')
  expect(git('rev-parse', 'main')).toBe(git('rev-parse', 'v2.0.10'))
  expect(git('diff', '--name-only', 'rsi', 'main')).toBe('apps/web/package.json\npackage.json')
  for (const file of ['package.json', 'apps/web/package.json']) {
    expect(JSON.parse(git('show', `main:${file}`)).version).toBe('2.0.10')
  }
  expect(git('branch', '--show-current')).toBe('rsi')
  expect(git('status', '--short')).toBe('M source')
  expect(repo.commands()).toEqual(releaseChecks)
  expect(new Set(run.mock.calls.map(([, , options]) => options.cwd)).size).toBe(1)
  run.mockClear()
  expect(await publishMain([], repo)).toEqual({ status: 'up_to_date' })
  expect(run).not.toHaveBeenCalled()
  expect(notify).not.toHaveBeenCalled()
  expect(git('worktree', 'list', '--porcelain').match(/^worktree /gm)).toHaveLength(1)
})

it('leaves refs intact both on preview and when the subsequent atomic push fails', async () => {
  const repo = repository()
  expect(await publishMain(['--dry-run', '--base', repo.base, '--source', 'HEAD'], repo))
    .toMatchObject({ status: 'dry_run', tag: 'v2.0.10' })
  expect(repo.commands()).toEqual(releaseChecks)
  expect(repo.notify).not.toHaveBeenCalled()
  repo.unchanged()

  const checks = repo.run.getMockImplementation()!
  repo.run.mockImplementation((command, args, options) => {
    if (command !== 'git') return checks(command, args, options)
    return { status: 1, stdout: '' }
  })
  await expect(publishMain([], repo)).rejects.toThrow(/exit 1/)
  expect(repo.run.mock.calls.at(-1)?.[1]).toEqual([
    'push', '--atomic', '--no-follow-tags', 'origin', expect.stringMatching(/:refs\/heads\/main$/), expect.stringMatching(/:refs\/tags\/v2\.0\.10$/),
  ])
  expect(repo.notify).toHaveBeenCalledOnce()
  repo.unchanged()
})

it('skips the Pi audit when --skip-audit is passed and runs install and tests', async () => {
  const repo = repository()
  expect(await publishMain(['--dry-run', '--skip-audit', '--base', repo.base, '--source', 'HEAD'], repo))
    .toMatchObject({ status: 'dry_run', tag: 'v2.0.10' })
  expect(repo.commands()).toEqual(releaseChecks.filter(([cmd]) => cmd !== 'pi'))
  expect(repo.notify).not.toHaveBeenCalled()
  repo.unchanged()
})

it.each([
  ['Public identifier check', 'tools/check-public-identifiers.mjs', 1, ''],
  ['pnpm install', 'install', 1, 'private install diagnostics'],
  ['pnpm test', 'test', 1, ''],
  ['pnpm test:e2e', 'test:e2e', 1, ''],
  ['Audit rejected release', '--print', 0, '{"verdict":"reject","summary":"unsafe","findings":["private"]}'],
  ['Invalid audit JSON', '--print', 0, 'malformed'],
] as const)('cleans up and alerts on %s failure', async (stage, failure, status, stdout) => {
  const repo = repository()
  const checks = repo.run.getMockImplementation()!
  repo.run.mockImplementation((command, args, options) => args[0] === failure ? { status, stdout } : checks(command, args, options))
  await expect(publishMain([], repo)).rejects.toThrow()
  expect(repo.commands()).toEqual(releaseChecks.slice(0, releaseChecks.findIndex(([, arg]) => arg === failure) + 1))
  const alert = status ? `${stage} — Process stopped (exit 1)` : `Pi privacy and security audit — ${stage}`
  expect(repo.notify).toHaveBeenCalledExactlyOnceWith(alert)
  repo.unchanged()
})

it('emits diagnostic stderr when a checked subprocess fails while keeping Bark alert fixed', async () => {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})
  onTestFinished(() => errorSpy.mockRestore())

  const repo = repository()
  const checks = repo.run.getMockImplementation()!
  repo.run.mockImplementation((command, args, options) => command === 'pi'
    ? { status: 1, stdout: '', stderr: 'Error: unknown flag --invalid\n' }
    : checks(command, args, options))

  await expect(publishMain(['--dry-run', '--base', repo.base, '--source', 'HEAD'], repo))
    .rejects.toThrow(/^Process stopped \(exit 1\)$/)
  expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('Error: unknown flag --invalid'))
  expect(repo.notify).toHaveBeenCalledExactlyOnceWith('Pi privacy and security audit — Process stopped (exit 1)')
  repo.unchanged()
})

it('allows RFC 2606 .invalid test fixtures in spec files while blocking them in non-test source files', async () => {
  const repo = repository()
  mkdirSync(join(repo.cwd, 'tools'), { recursive: true })
  writeFileSync(
    join(repo.cwd, 'tools/publish-main.spec.ts'),
    "const url = ['https://user', 'secretpass@example.invalid/repo.git'].join(':')\nexport const ok = url\n",
  )
  repo.git('add', 'tools/publish-main.spec.ts')
  repo.git('commit', '-m', 'test: add rfc2606 invalid domain redaction fixture')

  expect(await publishMain(['--dry-run', '--skip-audit', '--base', repo.base, '--source', 'HEAD'], repo))
    .toMatchObject({ status: 'dry_run', tag: 'v2.0.10' })
  expect(repo.notify).not.toHaveBeenCalled()

  writeFileSync(
    join(repo.cwd, 'tools/runtime.mjs'),
    `export const email = '${['secretpass', 'example.invalid'].join('@')}'\n`,
  )
  repo.git('add', 'tools/runtime.mjs')
  repo.git('commit', '-m', 'chore: add non-test invalid domain email')

  await expect(publishMain(['--dry-run', '--skip-audit', '--base', repo.base, '--source', 'HEAD'], repo))
    .rejects.toThrow('Non-noreply email in release: tools/runtime.mjs')
  expect(repo.notify).toHaveBeenCalledExactlyOnceWith('Sensitive file and privacy check — Non-noreply email in release: tools/runtime.mjs')
})

it('inherits native repository user.name and user.email without overriding or falling back when unset', async () => {
  vi.stubEnv('GIT_AUTHOR_NAME', undefined)
  vi.stubEnv('GIT_AUTHOR_EMAIL', undefined)
  vi.stubEnv('GIT_COMMITTER_NAME', undefined)
  vi.stubEnv('GIT_COMMITTER_EMAIL', undefined)
  onTestFinished(() => { vi.unstubAllEnvs() })

  const repo = repository()
  repo.git('config', 'user.name', 'Release Maintainer')
  repo.git('config', 'user.email', 'maintainer@example.org')
  const published = await publishMain(['--no-push', '--skip-audit'], repo)
  expect(published).toMatchObject({ status: 'published', tag: 'v2.0.10', pushed: false })
  expect(repo.git('show', '-s', '--format=%an|%cn|%ae|%ce', 'main'))
    .toBe('Release Maintainer|Release Maintainer|maintainer@example.org|maintainer@example.org')

  const unconfiguredRepo = repository()
  const emptyConfig = join(mkdtempSync(join(tmpdir(), 'empty-gitconfig-')), 'gitconfig')
  writeFileSync(emptyConfig, '')
  onTestFinished(() => rmSync(join(emptyConfig, '..'), { recursive: true, force: true }))
  unconfiguredRepo.git('config', '--unset', 'user.name')
  unconfiguredRepo.git('config', '--unset', 'user.email')
  unconfiguredRepo.git('config', 'user.useConfigOnly', 'true')
  vi.stubEnv('GIT_CONFIG_GLOBAL', emptyConfig)
  vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1')
  await expect(publishMain(['--no-push', '--skip-audit'], unconfiguredRepo)).rejects.toThrow()
  expect(unconfiguredRepo.notify).toHaveBeenCalledExactlyOnceWith('Updating main and the release tag — Failed')
  unconfiguredRepo.unchanged()
})
