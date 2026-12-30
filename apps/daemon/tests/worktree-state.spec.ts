import { existsSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { TicketError } from '../lib/core/ticket/types.mts'
import {
  checkGitLocks,
  isActiveGitProcess,
  parsePosixProcessTable,
  parseWindowsProcessTable,
  requireIdleGit,
  type IdleGitProbeOptions,
} from '../lib/core/vcs/worktree-state.mts'

interface PosixProcessRow {
  readonly pid: number
  readonly state?: string
  readonly commState?: string
  readonly argsState?: string
  readonly comm?: string
  readonly args?: string
}

function withStaleLock(run: (dir: string, lockPath: string) => Promise<void>): Promise<void> {
  const dir = mkdtempSync(join(tmpdir(), 'worktree-state-'))
  const lockPath = join(dir, 'index.lock')
  writeFileSync(lockPath, '')
  const staleTime = new Date(Date.now() - 180_000)
  utimesSync(lockPath, staleTime, staleTime)
  return run(dir, lockPath).finally(() => rmSync(dir, { recursive: true, force: true }))
}

function mockPosixProbe(rows: readonly PosixProcessRow[]) {
  const commStdout = rows
    .filter(row => row.comm !== undefined)
    .map(row => `${row.pid} ${row.commState ?? row.state ?? 'S'} ${row.comm}`)
    .join('\n')
  const argsStdout = rows
    .filter(row => row.args !== undefined)
    .map(row => {
      const state = row.argsState ?? row.state ?? 'S'
      return row.args ? `${row.pid} ${state} ${row.args}` : `${row.pid} ${state}`
    })
    .join('\n')

  return vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async (_file, args) => {
    if (args.includes('pid=,stat=,comm=')) return { stdout: commStdout }
    if (args.includes('pid=,stat=,args=')) return { stdout: argsStdout }
    throw new Error(`unexpected ps args: ${args.join(' ')}`)
  })
}

describe('worktree-state idle Git probe', () => {
  describe('excludes resident fsmonitor--daemon processes', () => {
    it('allows POSIX process tables containing only resident fsmonitor--daemon in standard and spaced paths', async () => {
      const runCommand = mockPosixProbe([
        { pid: 1, comm: '/sbin/launchd', args: '/sbin/launchd' },
        { pid: 10, comm: '/usr/local/bin/node', args: '/usr/local/bin/node /workspace/apps/daemon/lib/index.mts' },
        {
          pid: 11,
          comm: 'node',
          args: 'node /workspace/node_modules/.bin/vitest run apps/daemon/tests/git-checkout-workers-and-worktree-prepare.spec.ts',
        },
        { pid: 12, comm: '/bin/sh', args: "/bin/sh -c echo don't git" },
        { pid: 13, comm: '/usr/bin/python3', args: '/usr/bin/python3 scripts/git status' },
        { pid: 14, comm: 'ps' },
        { pid: 15, args: 'ps -A -ww -o pid=,args=' },
        { pid: 20, comm: 'git', args: 'git fsmonitor--daemon run --detach --ipc-threads=8' },
        { pid: 21, comm: '/usr/bin/git', args: '/usr/bin/git fsmonitor--daemon run --detach --ipc-threads=8' },
        {
          pid: 22,
          comm: '/opt/homebrew/Cellar/git/2.47.0/libexec/git-core/git',
          args: '/opt/homebrew/Cellar/git/2.47.0/libexec/git-core/git fsmonitor--daemon run --detach --ipc-threads=8',
        },
        { pid: 25, comm: '/Applications/Dev Tools/git', args: '/Applications/Dev Tools/git fsmonitor--daemon run --detach' },
        { pid: 26, comm: 'git', args: '/Applications/Dev Tools/git fsmonitor--daemon run --detach' },
        { pid: 27, comm: '/Applications/Dev - Tools/git', args: '/Applications/Dev - Tools/git fsmonitor--daemon run --detach' },
        { pid: 28, comm: '/usr/bin/git', args: '/usr/bin/git -C /workspace/repo --no-optional-locks fsmonitor--daemon run --detach' },
        { pid: 29, comm: '/usr/bin/git', args: '/usr/bin/git --git-dir=/workspace/repo/.git fsmonitor--daemon --detach run --ipc-threads 8' },
        { pid: 30, comm: '/usr/bin/git', args: '/usr/bin/git -c core.fsmonitor=true fsmonitor--daemon run --detach' },
        { pid: 31, comm: '/usr/libexec/git-core/git-fsmonitor--daemon', args: '/usr/libexec/git-core/git-fsmonitor--daemon run --detach' },
        { pid: 32, comm: 'git-fsmonitor--', args: '/usr/libexec/git-core/git-fsmonitor--daemon run --detach' },
      ])

      await expect(requireIdleGit({ platform: 'darwin', runCommand })).resolves.toBeUndefined()
      expect(runCommand).toHaveBeenCalledWith(
        'ps',
        ['-A', '-ww', '-o', 'pid=,stat=,comm='],
        expect.objectContaining({ encoding: 'utf8', windowsHide: true }),
      )
      expect(runCommand).toHaveBeenCalledWith(
        'ps',
        ['-A', '-ww', '-o', 'pid=,stat=,args='],
        expect.objectContaining({ encoding: 'utf8', windowsHide: true }),
      )
    })

    it('ignores POSIX zombie Git processes and exited (git) placeholders', async () => {
      const runCommand = mockPosixProbe([
        { pid: 1, state: 'Ss', comm: '/sbin/launchd', args: '/sbin/launchd' },
        { pid: 20, state: 'Z+', comm: '(git)', args: '(git)' },
        { pid: 21, state: 'Z', comm: 'git', args: '[git] <defunct>' },
        { pid: 22, state: 'ZE', comm: '/usr/bin/git', args: '/usr/bin/git rebase --continue' },
        { pid: 23, state: 'Z+', comm: '<defunct>', args: '<defunct>' },
        { pid: 24, state: 'X', comm: 'git', args: '' },
        { pid: 25, commState: 'S+', argsState: 'Z+', comm: '/usr/bin/git', args: '(git)' },
        { pid: 26, commState: 'Z+', argsState: 'S+', comm: '(git)', args: '/usr/bin/git rebase --continue' },
        { pid: 27, state: 'S+E', comm: '(git)', args: '(git)' },
        { pid: 28, state: 'S+', comm: '(git)', args: '(git)' },
        { pid: 29, state: 'S+', comm: '(git)' },
        { pid: 30, state: 'S+', args: '(git)' },
        { pid: 31, state: 'S+', comm: '(git-rebase)', args: '(git-rebase)' },
        { pid: 32, state: 'S+', comm: '(git)', args: '<defunct>' },
      ])

      await expect(requireIdleGit({ platform: 'darwin', runCommand })).resolves.toBeUndefined()
      expect(isActiveGitProcess({ name: '(git)', command: '(git)', state: 'Z+', platform: 'posix' })).toBe(false)
      expect(isActiveGitProcess({ name: 'git', command: '[git] <defunct>', state: 'Z', platform: 'posix' })).toBe(false)
      expect(isActiveGitProcess({ name: '(git)', command: '(git)', platform: 'posix' })).toBe(false)
      expect(isActiveGitProcess({ name: '(git)', platform: 'posix' })).toBe(false)
      expect(isActiveGitProcess({ command: '(git)', platform: 'posix' })).toBe(false)
      expect(isActiveGitProcess({ name: '(git-rebase)', command: '(git-rebase)', platform: 'posix' })).toBe(false)
      await withStaleLock(async (dir, lockPath) => {
        await expect(checkGitLocks(dir, true, { platform: 'darwin', runCommand })).resolves.toBeUndefined()
        expect(existsSync(lockPath)).toBe(false)
      })
    })

    it('allows Windows process tables containing only resident fsmonitor--daemon in quoted and unquoted paths', async () => {
      const payload = [
        { Name: 'System Idle Process', CommandLine: null },
        { Name: 'node.exe', CommandLine: '"C:\\Program Files\\nodejs\\node.exe" server.js git-status' },
        {
          Name: 'git.exe',
          CommandLine: '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fsmonitor--daemon run --detach --ipc-threads=8',
        },
        {
          Name: 'git.exe',
          CommandLine: 'C:\\Program Files\\Git\\mingw64\\libexec\\git-core\\git.exe fsmonitor--daemon run --detach --ipc-threads=8',
        },
        {
          Name: 'git.exe',
          CommandLine: '"C:\\Program Files\\Git\\cmd\\git.exe" -C "C:\\Work Area\\repo" "fsmonitor--daemon" "run"',
        },
        {
          Name: 'git.exe',
          CommandLine: '"C:\\Program Files\\Git\\cmd\\git.exe" -C "C:\\Work Area\\repo\\\\" fsmonitor--daemon run',
        },
        {
          Name: 'git-fsmonitor--daemon.exe',
          CommandLine: '"C:\\Program Files\\Git\\mingw64\\libexec\\git-core\\git-fsmonitor--daemon.exe" run --detach',
        },
      ]
      const runCommand = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => ({
        stdout: JSON.stringify(payload),
      }))

      await expect(requireIdleGit({ platform: 'win32', runCommand })).resolves.toBeUndefined()
      expect(runCommand).toHaveBeenCalledWith(
        'powershell.exe',
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', expect.stringContaining('Win32_Process')],
        expect.objectContaining({ encoding: 'utf8', windowsHide: true }),
      )
    })

    it('accepts a single-object JSON response from PowerShell when only fsmonitor--daemon is returned', async () => {
      const runCommand = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => ({
        stdout: JSON.stringify({
          Name: 'git.exe',
          CommandLine: '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fsmonitor--daemon run --detach',
        }),
      }))

      await expect(requireIdleGit({ platform: 'win32', runCommand })).resolves.toBeUndefined()
    })

    it('heals a stale index.lock when only fsmonitor--daemon is present', async () => {
      await withStaleLock(async (dir, lockPath) => {
        const runCommand = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => ({
          stdout: JSON.stringify([
            {
              Name: 'git.exe',
              CommandLine: '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fsmonitor--daemon run --detach --ipc-threads=8',
            },
          ]),
        }))

        await expect(checkGitLocks(dir, true, { platform: 'win32', runCommand })).resolves.toBeUndefined()
        expect(existsSync(lockPath)).toBe(false)
      })
    })
  })

  describe('blocks when active git or git-* commands are present', () => {
    it('blocks POSIX recovery when a real git command runs alongside fsmonitor--daemon', async () => {
      const runCommand = mockPosixProbe([
        { pid: 10, comm: '/usr/bin/git', args: '/usr/bin/git fsmonitor--daemon run --detach --ipc-threads=8' },
        { pid: 11, comm: '/usr/bin/git', args: '/usr/bin/git status --porcelain' },
      ])

      await expect(requireIdleGit({ platform: 'linux', runCommand })).rejects.toSatisfy(
        (error: unknown) => error instanceof TicketError && error.code === 'worktree_busy',
      )
    })

    it('blocks when process comm reveals git even if argv[0] is rewritten or args are unavailable', async () => {
      const rewrittenArgv = mockPosixProbe([
        { pid: 10, comm: '/usr/bin/git', args: 'custom-wrapper fsmonitor--daemon run --detach' },
      ])
      await expect(requireIdleGit({ platform: 'linux', runCommand: rewrittenArgv })).rejects.toMatchObject({
        code: 'worktree_busy',
      })

      const missingArgs = mockPosixProbe([
        { pid: 10, comm: '/usr/bin/git', args: '' },
      ])
      await expect(requireIdleGit({ platform: 'linux', runCommand: missingArgs })).rejects.toMatchObject({
        code: 'worktree_busy',
      })

      const missingArgsRow = mockPosixProbe([
        { pid: 1, comm: '/sbin/init', args: '/sbin/init' },
        { pid: 10, comm: '/usr/bin/git' },
      ])
      await expect(requireIdleGit({ platform: 'linux', runCommand: missingArgsRow })).rejects.toMatchObject({
        code: 'worktree_busy',
      })

      const missingCommRow = mockPosixProbe([
        { pid: 1, comm: '/sbin/init', args: '/sbin/init' },
        { pid: 10, args: '/usr/bin/git fsmonitor--daemon run --detach' },
      ])
      await expect(requireIdleGit({ platform: 'linux', runCommand: missingCommRow })).rejects.toMatchObject({
        code: 'worktree_busy',
      })
    })

    it('blocks non-resident fsmonitor--daemon actions, missing args, and mismatched names', () => {
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git fsmonitor--daemon' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git fsmonitor--daemon start' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git fsmonitor--daemon stop' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git fsmonitor--daemon status' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git fsmonitor--daemon run --help' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git fsmonitor--daemon run extra' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git fsmonitor--daemon run --ipc-threads' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git-fsmonitor--daemon', command: '/usr/libexec/git-core/git-fsmonitor--daemon' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git-fsmonitor--daemon', command: '/usr/libexec/git-core/git-fsmonitor--daemon stop' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git-fsmonitor--daemon.exe' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git-lfs', command: '/usr/bin/git fsmonitor--daemon run --detach' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git.exe', command: 'other.exe fsmonitor--daemon run' })).toBe(true)
      expect(isActiveGitProcess({ command: '/usr/bin/git fsmonitor--daemon run --detach' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git commit -m "fix fsmonitor--daemon"' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git grep fsmonitor--daemon' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/Applications/Dev Tools/git rebase --continue' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '(git) fsmonitor--daemon run' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '(git) fsmonitor--daemon run', state: 'S+', platform: 'posix' })).toBe(true)
      expect(isActiveGitProcess({ name: '(git)', command: '(git) fsmonitor--daemon run', state: 'S+', platform: 'posix' })).toBe(true)
      expect(isActiveGitProcess({ name: '(git)', command: '/usr/bin/git status', state: 'S+', platform: 'posix' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '(git)', state: 'S+', platform: 'posix' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '[git] fsmonitor--daemon run' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git.exe', command: '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe"' })).toBe(true)
    })

    it('blocks when POSIX ps output has literal apostrophes, quotes, or ambiguous whitespace', async () => {
      expect(isActiveGitProcess({
        name: '/usr/bin/git',
        command: "/usr/bin/git -c user.name=O'Brien commit -m don't fsmonitor--daemon run",
        platform: 'posix',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: '/usr/bin/git',
        command: "/usr/bin/git -c a='b commit -m c' fsmonitor--daemon run",
        platform: 'posix',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: '/usr/bin/git',
        command: '/usr/bin/git -c a="b commit -m c" fsmonitor--daemon run',
        platform: 'posix',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: '/usr/bin/git',
        command: "/usr/bin/git -C /tmp/it's commit -m 'msg fsmonitor--daemon run",
        platform: 'posix',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: '/usr/bin/git',
        command: '/usr/bin/git --namespace  commit fsmonitor--daemon run',
        platform: 'posix',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: '/usr/bin/git',
        command: '/usr/bin/git -C\t/workspace/repo fsmonitor--daemon run',
        platform: 'posix',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: '/opt/Dev Tools/git',
        command: '"/opt/Dev Tools/git" fsmonitor--daemon run --detach',
        platform: 'posix',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: '/opt/Dev Tools/git',
        command: "'/opt/Dev Tools/git' fsmonitor--daemon run --detach",
        platform: 'posix',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: 'git',
        command: '/usr/bin/git fsmonitor--daemon "run"',
        platform: 'posix',
      })).toBe(true)

      await withStaleLock(async (dir, lockPath) => {
        const commitWithApostrophes = mockPosixProbe([
          { pid: 10, comm: '/usr/bin/git', args: '/usr/bin/git fsmonitor--daemon run --detach' },
          {
            pid: 11,
            comm: '/usr/bin/git',
            args: "/usr/bin/git -c user.name=O'Brien commit -m don't fsmonitor--daemon run",
          },
        ])

        await expect(checkGitLocks(dir, true, { platform: 'darwin', runCommand: commitWithApostrophes })).rejects.toMatchObject({
          code: 'worktree_busy',
        })
        expect(existsSync(lockPath)).toBe(true)
      })
    })

    it('blocks when quotes are unclosed, escaped, single-quoted, or lost in a Git command line', () => {
      expect(isActiveGitProcess({ name: 'git', command: '"/usr/bin/git fsmonitor--daemon run' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '"/usr/bin/git" fsmonitor--daemon "run' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: "'/opt/Dev Tools/git fsmonitor--daemon run" })).toBe(true)
      expect(isActiveGitProcess({ name: 'git.exe', command: '"C:\\Program Files\\Git\\bin\\git.exe" -C "C:\\Repo fsmonitor--daemon run' })).toBe(true)
      expect(isActiveGitProcess({
        name: 'git.exe',
        command: '"C:\\Program Files\\Git\\bin\\git.exe" -c user.name=O\'Brien commit -m it\'s fsmonitor--daemon run',
        platform: 'windows',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: 'git.exe',
        command: "'C:\\Program Files\\Git\\cmd\\git.exe' fsmonitor--daemon run",
        platform: 'windows',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: 'git.exe',
        command: '"C:\\Program Files\\Git\\bin\\git.exe" -c a=\\" commit -m \\" fsmonitor--daemon run',
        platform: 'windows',
      })).toBe(true)
      expect(isActiveGitProcess({
        name: 'git.exe',
        command: '"C:\\Program Files\\Git\\bin\\git.exe" -C "C:\\Repo""x" fsmonitor--daemon run',
        platform: 'windows',
      })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '"/usr/bin/git"fsmonitor--daemon run' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git -C /workspace/my fsmonitor--daemon status' })).toBe(true)
      expect(isActiveGitProcess({ name: 'git', command: '/usr/bin/git -C /workspace/my fsmonitor--daemon run status' })).toBe(true)
      expect(isActiveGitProcess({ command: '"/usr/bin/git fsmonitor--daemon run' })).toBe(true)
      expect(isActiveGitProcess({ name: 'env', command: '"/usr/bin/git status' })).toBe(true)
    })

    it('blocks when git-lfs or other git-* helpers are active on POSIX or Windows', async () => {
      const posixRun = mockPosixProbe([
        { pid: 10, comm: '/usr/bin/git', args: '/usr/bin/git fsmonitor--daemon run --detach --ipc-threads=8' },
        { pid: 11, comm: '/usr/local/bin/git-lfs', args: '/usr/local/bin/git-lfs filter-process' },
      ])
      await expect(requireIdleGit({ platform: 'darwin', runCommand: posixRun })).rejects.toMatchObject({
        code: 'worktree_busy',
      })

      const winRun = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => ({
        stdout: JSON.stringify([
          {
            Name: 'git.exe',
            CommandLine: '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fsmonitor--daemon run --detach',
          },
          {
            Name: 'git-lfs.exe',
            CommandLine: '"C:\\Program Files\\Git\\mingw64\\bin\\git-lfs.exe" smudge -- data.bin',
          },
        ]),
      }))
      await expect(requireIdleGit({ platform: 'win32', runCommand: winRun })).rejects.toMatchObject({
        code: 'worktree_busy',
      })
    })

    it('fails closed when Windows reports git.exe or git-fsmonitor--daemon.exe without CommandLine', async () => {
      const gitWithoutArgs = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => ({
        stdout: JSON.stringify([
          { Name: 'node.exe', CommandLine: 'node.exe app.js' },
          { Name: 'git.exe', CommandLine: null },
        ]),
      }))
      await expect(requireIdleGit({ platform: 'win32', runCommand: gitWithoutArgs })).rejects.toMatchObject({
        code: 'worktree_busy',
      })

      const fsmonitorWithoutArgs = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => ({
        stdout: JSON.stringify([
          { Name: 'node.exe', CommandLine: 'node.exe app.js' },
          { Name: 'git-fsmonitor--daemon.exe', CommandLine: null },
        ]),
      }))
      await expect(requireIdleGit({ platform: 'win32', runCommand: fsmonitorWithoutArgs })).rejects.toMatchObject({
        code: 'worktree_busy',
      })
    })

    it('preserves a stale index.lock when a real git command is active', async () => {
      await withStaleLock(async (dir, lockPath) => {
        const runCommand = mockPosixProbe([
          { pid: 10, comm: '/usr/bin/git', args: '/usr/bin/git fsmonitor--daemon run --detach' },
          { pid: 11, comm: '/usr/bin/git', args: '/usr/bin/git -C /workspace/repo rebase --continue' },
        ])

        await expect(checkGitLocks(dir, true, { platform: 'darwin', runCommand })).rejects.toMatchObject({
          code: 'worktree_busy',
        })
        expect(existsSync(lockPath)).toBe(true)
      })
    })
  })

  describe('handles pathological command lines linearly without catastrophic backtracking', () => {
    it('parses long spaced POSIX and Windows paths in linear time', () => {
      const posixSpaces = `/a${' '.repeat(50_000)}x`
      const posixSegments = `/a${' x'.repeat(25_000)}`
      const winSpaces = `C:\\a${' '.repeat(50_000)}x`
      const winSegments = `C:\\a${' x'.repeat(25_000)}`

      const started = performance.now()
      expect(isActiveGitProcess({ name: 'node', command: posixSpaces })).toBe(false)
      expect(isActiveGitProcess({ name: 'node', command: posixSegments })).toBe(false)
      expect(isActiveGitProcess({ name: 'node.exe', command: winSpaces })).toBe(false)
      expect(isActiveGitProcess({ name: 'node.exe', command: winSegments })).toBe(false)
      expect(isActiveGitProcess({ name: 'git', command: `${posixSpaces}/git status` })).toBe(true)
      expect(isActiveGitProcess({ name: 'git.exe', command: `${winSpaces}\\git.exe status` })).toBe(true)
      expect(performance.now() - started).toBeLessThan(1_000)
    })
  })

  describe('fails closed on probe errors, incomplete records, and unusable output', () => {
    it('blocks when either POSIX ps command or Windows probe rejects', async () => {
      const alwaysReject = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => {
        throw new Error('probe timed out')
      })

      await expect(requireIdleGit({ platform: 'darwin', runCommand: alwaysReject })).rejects.toMatchObject({
        code: 'worktree_busy',
      })
      await expect(requireIdleGit({ platform: 'win32', runCommand: alwaysReject })).rejects.toMatchObject({
        code: 'worktree_busy',
      })

      const argsFails = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async (_file, args) => {
        if (args.includes('pid=,stat=,comm=')) return { stdout: '1 Ss /sbin/launchd\n' }
        throw new Error('ps args failed')
      })
      await expect(requireIdleGit({ platform: 'darwin', runCommand: argsFails })).rejects.toMatchObject({
        code: 'worktree_busy',
      })

      const undefinedResult = vi.fn(async () => undefined) as unknown as NonNullable<IdleGitProbeOptions['runCommand']>
      await expect(requireIdleGit({ platform: 'darwin', runCommand: undefinedResult })).rejects.toMatchObject({
        code: 'worktree_busy',
      })
      await expect(requireIdleGit({ platform: 'win32', runCommand: undefinedResult })).rejects.toMatchObject({
        code: 'worktree_busy',
      })
    })

    it('blocks on empty, malformed, or incomplete process records and preserves stale locks', async () => {
      expect(parsePosixProcessTable('   \n\t\n', '1 S /sbin/init')).toBeUndefined()
      expect(parsePosixProcessTable('1 S /sbin/init', '   \n\t\n')).toBeUndefined()
      expect(parsePosixProcessTable('not-a-pid S /sbin/init', '1 S /sbin/init')).toBeUndefined()
      expect(parsePosixProcessTable('1   ', '1 S /sbin/init')).toBeUndefined()
      expect(parsePosixProcessTable('1 S   ', '1 S /sbin/init')).toBeUndefined()
      expect(parsePosixProcessTable('1 /sbin/init', '1 S /sbin/init')).toBeUndefined()
      expect(parsePosixProcessTable('1 S /sbin/init', '1 /sbin/init')).toBeUndefined()
      expect(parsePosixProcessTable('1 S /sbin/init\n1 S /usr/bin/node', '1 S /sbin/init')).toBeUndefined()
      expect(parsePosixProcessTable('1 S /sbin/init', '1 S /sbin/init\n2 S   ')).toBeUndefined()
      expect(parsePosixProcessTable('1 S /sbin/init', 'bad-line')).toBeUndefined()

      expect(parseWindowsProcessTable('   \n')).toBeUndefined()
      expect(parseWindowsProcessTable('not-json')).toBeUndefined()
      expect(parseWindowsProcessTable('[]')).toBeUndefined()
      expect(parseWindowsProcessTable('null')).toBeUndefined()
      expect(parseWindowsProcessTable('{}')).toBeUndefined()
      expect(parseWindowsProcessTable('[[]]')).toBeUndefined()
      expect(parseWindowsProcessTable(JSON.stringify([
        { Name: 'node.exe', CommandLine: 'node.exe app.js' },
        { Name: null, CommandLine: null },
      ]))).toBeUndefined()
      expect(parseWindowsProcessTable(JSON.stringify([
        { Name: 'node.exe', CommandLine: 'node.exe app.js' },
        { Name: '', CommandLine: 'some-process' },
      ]))).toBeUndefined()
      expect(parseWindowsProcessTable(JSON.stringify([
        { Name: 'node.exe', CommandLine: 123 },
      ]))).toBeUndefined()
      expect(parseWindowsProcessTable(JSON.stringify([
        { Name: 'node.exe' },
      ]))).toBeUndefined()
      expect(parseWindowsProcessTable(JSON.stringify({
        Name: 'node.exe',
      }))).toBeUndefined()
      expect(parseWindowsProcessTable(JSON.stringify([
        {
          Name: 'git.exe',
          CommandLine: '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fsmonitor--daemon run --detach',
        },
        { Name: 'node.exe' },
      ]))).toBeUndefined()
      expect(parseWindowsProcessTable(JSON.stringify([
        { CommandLine: 'node.exe app.js' },
      ]))).toBeUndefined()
      expect(isActiveGitProcess({})).toBe(true)

      await withStaleLock(async (dir, lockPath) => {
        const emptyRun = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => ({ stdout: '   \n' }))
        await expect(checkGitLocks(dir, true, { platform: 'linux', runCommand: emptyRun })).rejects.toMatchObject({
          code: 'worktree_busy',
        })
        expect(existsSync(lockPath)).toBe(true)

        const incompleteWinRun = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => ({
          stdout: JSON.stringify([
            { Name: 'node.exe', CommandLine: 'node.exe app.js' },
            { Name: null, CommandLine: null },
          ]),
        }))
        await expect(checkGitLocks(dir, true, { platform: 'win32', runCommand: incompleteWinRun })).rejects.toMatchObject({
          code: 'worktree_busy',
        })
        expect(existsSync(lockPath)).toBe(true)

        const missingCommandLineFieldWinRun = vi.fn<NonNullable<IdleGitProbeOptions['runCommand']>>(async () => ({
          stdout: JSON.stringify([
            {
              Name: 'git.exe',
              CommandLine: '"C:\\Program Files\\Git\\mingw64\\bin\\git.exe" fsmonitor--daemon run --detach',
            },
            { Name: 'node.exe' },
          ]),
        }))
        await expect(checkGitLocks(dir, true, { platform: 'win32', runCommand: missingCommandLineFieldWinRun })).rejects.toMatchObject({
          code: 'worktree_busy',
        })
        expect(existsSync(lockPath)).toBe(true)
      })
    })
  })
})
